import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Connection } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { createConnections as CreateConnections, Connections } from './connection';
import type { ConnectionRecord } from '~/models/connection';
import type * as Tenancy from '~/config/tenantContext';

// The store's encryption reads its key when the module loads, so both are set before it does.
process.env.CREDS_KEY = 'c'.repeat(64);
process.env.CREDS_IV = 'd'.repeat(32);

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const TOKEN = 'github_pat_example_token';
const SECRET = 'a-webhook-secret-of-some-length';

let server: MongoMemoryServer;
let Row: Model<ConnectionRecord>;
let connections: Connections;
let createConnections: typeof CreateConnections;
let tenancy: typeof Tenancy;

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenancy.tenantStorage.run({ tenantId }, fn);

const added = (tenantId = 'tenant-a'): Promise<Connection> =>
  as(tenantId, () =>
    connections.token({
      account: { id: '42', name: 'octocat' },
      token: TOKEN,
      secret: SECRET,
      createdBy: 'user-1',
    }),
  );

beforeAll(async () => {
  tenancy = await import('~/config/tenantContext');
  ({ createConnections } = await import('./connection'));
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  if (mongoose.models.AgentEventConnection) mongoose.deleteModel('AgentEventConnection');
  connections = createConnections(mongoose);
  Row = mongoose.models.AgentEventConnection as Model<ConnectionRecord>;
  await Row.collection.deleteMany({});
});

describe('a GitHub token connection', () => {
  it('is a GitHub connection of its own kind, addressed by its id, whose token and secret are sealed', async () => {
    const connection = await added();
    expect(connection).toMatchObject({
      provider: 'github',
      kind: 'github_token',
      installation: connection.id,
      account: { id: '42', name: 'octocat' },
      status: 'active',
      tenantId: 'tenant-a',
    });
    const raw = await Row.collection.findOne({ id: connection.id });
    expect(JSON.stringify(raw)).not.toContain(TOKEN);
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    // An ordinary read carries neither.
    const listed = await as('tenant-a', () => connections.list());
    expect(JSON.stringify(listed)).not.toContain(TOKEN);
  });

  it('hands its token, secret and webhooks only to a trusted read, whichever tenant holds it', async () => {
    const connection = await added();
    await expect(connections.held(connection.id)).resolves.toEqual({
      connection: expect.objectContaining({ id: connection.id }),
      token: TOKEN,
      secret: SECRET,
      hooks: [],
    });
    await expect(connections.secrets(connection.id)).resolves.toEqual({
      connection: expect.objectContaining({ id: connection.id, kind: 'github_token' }),
      secrets: [SECRET],
    });
    await expect(connections.held('conn_missing')).resolves.toBeNull();
  });

  it('keeps its webhooks as a reconcile left them, oldest reconciled first for the next pass', async () => {
    const first = await added('tenant-a');
    const second = await added('tenant-b');
    await connections.hooked(first.id, [
      { target: 'octo/widgets', id: 7, events: ['check_suite'], status: 'active' },
      { target: 'acme', events: ['check_suite'], status: 'failed', error: 'forbidden' },
    ]);
    // Never reconciled comes before reconciled.
    expect((await connections.tokens(10)).map((connection) => connection.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(await connections.tokens(1)).toHaveLength(1);
    const shown = await as('tenant-a', () => connections.hooks([first.id, second.id]));
    expect(shown.get(first.id)).toEqual([
      { target: 'octo/widgets', events: ['check_suite'], status: 'active' },
      { target: 'acme', events: ['check_suite'], status: 'failed', error: 'forbidden' },
    ]);
    // Another tenant's connection is not listed.
    expect(shown.has(second.id)).toBe(false);
  });

  it('lets one reconcile hold its lease, and asks the holder to run again for one that waited', async () => {
    const connection = await added();
    const first = await connections.lease(connection.id);
    expect(first).toEqual(expect.any(String));
    await expect(connections.lease(connection.id)).resolves.toBeNull();
    await expect(connections.extend(connection.id, first as string)).resolves.toBe(true);
    // Asked again while it ran: the holder keeps the lease for one more pass.
    await expect(connections.settled(connection.id, first as string)).resolves.toBe(true);
    await expect(connections.settled(connection.id, first as string)).resolves.toBe(false);
    const second = await connections.lease(connection.id);
    expect(second).toEqual(expect.any(String));
    // A lease left by a pass that stopped is taken over once it lapses, and the old holder is
    // fenced out: it can neither extend it nor record webhooks under it.
    await Row.collection.updateOne(
      { id: connection.id },
      { $set: { hooksLease: new Date(Date.now() - 10 * 60 * 1000) } },
    );
    const third = await connections.lease(connection.id);
    expect(third).toEqual(expect.any(String));
    await expect(connections.extend(connection.id, second as string)).resolves.toBe(false);
    await expect(connections.hooked(connection.id, [], second as string)).resolves.toBe(false);
    await expect(connections.hooked(connection.id, [], third as string)).resolves.toBe(true);
  });

  it('keeps the lease for a rerun asked for while it was being given back', async () => {
    const connection = await added();
    const lease = (await connections.lease(connection.id)) as string;
    // A save arrives as the holder settles: it finds the lease held and asks for a rerun.
    await expect(connections.lease(connection.id)).resolves.toBeNull();
    await expect(connections.settled(connection.id, lease)).resolves.toBe(true);
    // No rerun pending now: the lease is let go, and a later pass takes it.
    await expect(connections.settled(connection.id, lease)).resolves.toBe(false);
    await expect(connections.lease(connection.id)).resolves.toEqual(expect.any(String));
  });

  it('is adopted as personal: the migration reads its kind', async () => {
    const connection = await added();
    const [unowned] = await connections.unowned([connection.resourceId as string]);
    expect(unowned).toMatchObject({ createdBy: 'user-1', kind: 'github_token' });
  });

  it('is refused without a tenant in scope, a token or a long enough secret', async () => {
    await expect(
      tenancy.runAsSystem(() =>
        connections.token({
          account: { id: '1', name: 'x' },
          token: TOKEN,
          secret: SECRET,
          createdBy: 'u',
        }),
      ),
    ).rejects.toThrow(/tenant scope/);
    await expect(
      as('tenant-a', () =>
        connections.token({
          account: { id: '1', name: 'x' },
          token: TOKEN,
          secret: 'short',
          createdBy: 'u',
        }),
      ),
    ).rejects.toThrow(/secret/);
  });
});
