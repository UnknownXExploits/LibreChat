import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ConnectionError, PermissionBits } from 'librechat-data-provider';
import { tenantStorage, createConnections } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { Connections } from '@librechat/data-schemas';
import type { EventsConfigSource } from './settings';
import type { TokenHooks } from './provider';
import { createTokenHandlers, createTokenUpkeep } from './tokens';

// A token connection's token and secret are encrypted with a key the store reads when it loads.
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = process.env.CREDS_KEY || 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const TENANT = 'tenant_tokens';
const TOKEN = 'github_pat_example';

let server: MongoMemoryServer;
let connections: Connections;
let config: EventsConfigSource | null;
let hooks: jest.Mocked<TokenHooks>;
let bits: number;
const sharing = {
  welcome: jest.fn(async () => undefined),
  forget: jest.fn(async () => undefined),
  describe: jest.fn(async (listed: unknown[]) =>
    listed.map(() => ({ resourceId: 'r', permissions: bits })),
  ),
};

const allowing = (kinds: string[]): EventsConfigSource =>
  ({
    endpoints: { agents: { events: { enabled: true, connections: { kinds } } } },
  }) as EventsConfigSource;

function build(): express.Express {
  const handlers = createTokenHandlers({
    connections,
    getAppConfig: async () => config,
    env: {},
    providers: { get: () => ({ admit: () => null, tokens: hooks }) },
    sharing,
  });
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = { id: OWNER, role: 'USER', tenantId: TENANT };
    tenantStorage.run({ tenantId: TENANT }, next);
  });
  app.post('/tokens', handlers.create as unknown as express.RequestHandler);
  app.delete('/tokens/:id', handlers.remove as unknown as express.RequestHandler);
  return app;
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  connections = createConnections(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await mongoose.models.AgentEventConnection?.deleteMany({});
  config = allowing(['github_app', 'github_token']);
  bits = PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
  hooks = {
    account: jest.fn<ReturnType<TokenHooks['account']>, Parameters<TokenHooks['account']>>(
      async () => ({ ok: true, value: { id: '42', name: 'octocat' } }),
    ),
    targets: jest.fn<string[], Parameters<TokenHooks['targets']>>((filters) =>
      (filters?.repositories ?? [])
        .filter((entry) => entry.includes('/'))
        .map((entry) => (entry.endsWith('/*') ? entry.slice(0, -2) : entry)),
    ),
    check: jest.fn<ReturnType<TokenHooks['check']>, Parameters<TokenHooks['check']>>(
      async () => 'ok',
    ),
    reconcile: jest.fn<Promise<boolean>, [string]>(async () => true),
    clear: jest.fn<ReturnType<TokenHooks['clear']>, [string]>(async () => 'cleared'),
  };
  jest.clearAllMocks();
});

describe('adding a GitHub token connection', () => {
  it('names it by the account GitHub says the token is, owns it, and never returns the token', async () => {
    const res = await request(build()).post('/tokens').send({ token: TOKEN, name: 'Mine' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      provider: 'github',
      kind: 'github_token',
      account: { id: '42', name: 'octocat' },
      name: 'Mine',
      createdBy: OWNER,
      hooks: [],
    });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    expect(hooks.account).toHaveBeenCalledWith(TOKEN);
    expect(sharing.welcome).toHaveBeenCalledWith(expect.objectContaining({ id: res.body.id }));
    // Stored encrypted, and handed back in the clear only to a trusted read.
    const raw = await mongoose.models.AgentEventConnection.findOne({ id: res.body.id })
      .select('+token +secrets')
      .lean<{ token: string; secrets: Array<{ value: string }> }>();
    expect(raw?.token).not.toContain(TOKEN);
    const held = await connections.held(res.body.id);
    expect(held).toMatchObject({ token: TOKEN, hooks: [] });
    expect(held?.secret).toHaveLength(64);
  });

  it('refuses a token GitHub does not accept, a kind the deployment does not list, and a bad body', async () => {
    hooks.account.mockResolvedValueOnce({ ok: false, error: { code: 'credential' } });
    let res = await request(build()).post('/tokens').send({ token: TOKEN });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(ConnectionError.token);
    config = allowing(['github_app']);
    res = await request(build()).post('/tokens').send({ token: TOKEN });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(ConnectionError.kind);
    res = await request(build()).post('/tokens').send({ token: '' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(ConnectionError.invalid);
    config = null;
    res = await request(build()).post('/tokens').send({ token: TOKEN });
    expect(res.status).toBe(503);
    expect(await mongoose.models.AgentEventConnection.countDocuments({})).toBe(0);
  });
});

describe('removing a GitHub token connection', () => {
  it('clears its webhooks, then removes it and its access entries, for whoever may delete it', async () => {
    const made = await request(build()).post('/tokens').send({ token: TOKEN });
    bits = PermissionBits.VIEW;
    let res = await request(build()).delete(`/tokens/${made.body.id}`);
    expect(res.status).toBe(403);
    expect(hooks.clear).not.toHaveBeenCalled();
    bits = PermissionBits.VIEW | PermissionBits.DELETE;
    res = await request(build()).delete(`/tokens/${made.body.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: made.body.id, removed: true });
    expect(hooks.clear).toHaveBeenCalledWith(made.body.id);
    expect(sharing.forget).toHaveBeenCalled();
    expect(await connections.held(made.body.id)).toBeNull();
  });

  it('is refused while a reconcile under way holds the connection, and keeps it', async () => {
    const made = await request(build()).post('/tokens').send({ token: TOKEN });
    hooks.clear.mockResolvedValueOnce('busy');
    const res = await request(build()).delete(`/tokens/${made.body.id}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(ConnectionError.unavailable);
    expect(await connections.held(made.body.id)).not.toBeNull();
  });

  it('answers a connection that is no token connection, or not shared, as missing', async () => {
    const res = await request(build()).delete('/tokens/conn_00000000-0000-4000-8000-000000000009');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe(ConnectionError.missing);
  });
});

describe('the upkeep a subscription save asks for', () => {
  const upkeep = () =>
    createTokenUpkeep({
      getAppConfig: async () => config,
      env: {},
      providers: { get: () => ({ admit: () => null, tokens: hooks }) },
    });
  const connection = {
    id: 'conn_00000000-0000-4000-8000-000000000001',
    provider: 'github' as const,
    kind: 'github_token' as const,
    installation: 'conn_00000000-0000-4000-8000-000000000001',
    account: { id: '42', name: 'octocat' },
    status: 'active' as const,
    createdBy: OWNER,
  };

  it('needs a repository to hook, and says what GitHub answered', async () => {
    await expect(upkeep().check(connection, undefined)).resolves.toBe('repositories');
    await expect(upkeep().check(connection, { repositories: ['12345'] })).resolves.toBe(
      'repositories',
    );
    await expect(upkeep().check(connection, { repositories: ['octo/*'] })).resolves.toBe('ok');
    expect(hooks.check).toHaveBeenCalledWith(connection.id, ['octo']);
    hooks.check.mockResolvedValueOnce('credential');
    await expect(upkeep().check(connection, { repositories: ['a/b'] })).resolves.toBe('forbidden');
    hooks.check.mockResolvedValueOnce('limited');
    await expect(upkeep().check(connection, { repositories: ['a/b'] })).resolves.toBe(
      'unavailable',
    );
  });

  it('reconciles at once, and leaves a failure to the next pass', async () => {
    hooks.reconcile.mockRejectedValueOnce(new Error('down'));
    upkeep().changed(connection.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(hooks.reconcile).toHaveBeenCalledWith(connection.id);
  });
});
