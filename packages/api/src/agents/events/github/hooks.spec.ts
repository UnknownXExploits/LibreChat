import type { Connection } from 'librechat-data-provider';
import type { StoredHook } from '@librechat/data-schemas';
import type { TokenStore } from '../provider';
import { gitHubTokenHooks, wantedHooks, targetsOf, eventsOf } from './hooks';
import { createTokenClient } from './token';

const ID = 'conn_00000000-0000-4000-8000-000000000001';
const ADDRESS = `https://chat.example.com/api/agents/events/in/github/${ID}`;
const TOKEN = 'github_pat_example';
const SECRET = 'hook-secret';

const connection: Connection = {
  id: ID,
  provider: 'github',
  kind: 'github_token',
  installation: ID,
  account: { id: '42', name: 'octocat' },
  status: 'active',
  createdBy: 'user-1',
};

type Call = { method: string; path: string; body?: Record<string, unknown> };

/**
 * GitHub's REST API for one account's token, as far as webhooks go: repository and organization
 * hooks held in memory, answered the way GitHub answers them.
 */
function fakeGitHub(options: { admin?: boolean; forbidden?: string[]; down?: boolean } = {}) {
  const hooks = new Map<string, Array<{ id: number; config: { url: string }; events: string[] }>>();
  const calls: Call[] = [];
  let next = 100;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    calls.push({ method, path: url.pathname, ...(body && { body }) });
    if (options.down) throw new Error('connect ECONNREFUSED');
    if ((init?.headers as Record<string, string>).Authorization !== `Bearer ${TOKEN}`) {
      return json(401, { message: 'Bad credentials' });
    }
    if (url.pathname === '/user') return json(200, { id: 42, login: 'octocat' });
    const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (repo) {
      return json(200, {
        id: 7,
        full_name: `${repo[1]}/${repo[2]}`,
        html_url: `https://github.com/${repo[1]}/${repo[2]}`,
        permissions: { admin: options.admin !== false, push: true, pull: true },
      });
    }
    const match = /^\/(?:repos\/([^/]+\/[^/]+)|orgs\/([^/]+))\/hooks(?:\/(\d+))?$/.exec(
      url.pathname,
    );
    if (match == null) return json(404, { message: 'Not Found' });
    const target = (match[1] ?? match[2]).toLowerCase();
    if (options.forbidden?.includes(target))
      return json(403, { message: 'Must have admin rights' });
    const held = hooks.get(target) ?? [];
    hooks.set(target, held);
    const id = match[3] == null ? null : Number(match[3]);
    if (method === 'GET') return json(200, held);
    if (method === 'POST') {
      const config = body?.config as { url: string };
      if (held.some((hook) => hook.config.url === config.url)) {
        return json(422, { message: 'Hook already exists on this repository' });
      }
      const made = { id: next++, config: { url: config.url }, events: body?.events as string[] };
      held.push(made);
      return json(201, made);
    }
    const found = held.find((hook) => hook.id === id);
    if (found == null) return json(404, { message: 'Not Found' });
    if (method === 'PATCH') {
      found.events = body?.events as string[];
      return json(200, found);
    }
    held.splice(held.indexOf(found), 1);
    return new Response(null, { status: 204 });
  };
  return { fetch, hooks, calls };
}

function store(
  subscriptions: Array<{ events: string[]; repositories?: string[]; watch?: boolean }>,
  url = 'https://chat.example.com',
) {
  const saved: {
    hooks: StoredHook[];
    leased: boolean;
    again: boolean;
    token: string | null;
    watched: string[];
    lost: boolean;
  } = { hooks: [], leased: false, again: false, token: null, watched: [], lost: false };
  let issued = 0;
  const tokens: TokenStore = {
    held: async (id) =>
      id === ID ? { connection, token: TOKEN, secret: SECRET, hooks: saved.hooks } : null,
    hooked: async (_id, hooks, lease) => {
      if (lease !== saved.token) return false;
      saved.hooks = hooks;
      return true;
    },
    tokens: async () => [connection],
    wanted: async () =>
      subscriptions.map(({ events, repositories, watch }) => ({
        events: events as never,
        watch: watch === true,
        ...(repositories && { filters: { repositories } }),
      })),
    ingress: (id) => `${url}/api/agents/events/in/github/${id}`,
    watched: async () => saved.watched,
    lease: async (_id, ask = true) => {
      if (saved.leased) {
        if (ask) saved.again = true;
        return null;
      }
      saved.leased = true;
      saved.token = `lease-${++issued}`;
      return saved.token;
    },
    extend: async (_id, lease) => !saved.lost && lease === saved.token,
    settled: async (_id, lease) => {
      if (lease !== saved.token) return false;
      if (saved.again) {
        saved.again = false;
        return true;
      }
      saved.leased = false;
      saved.token = null;
      return false;
    },
  };
  return { tokens, saved };
}

const open = (github: ReturnType<typeof fakeGitHub>, tokens: TokenStore) =>
  gitHubTokenHooks(createTokenClient({ host: 'github.com', timeoutMs: 1_000 }, github), tokens);

describe('what a token connection needs webhooks for', () => {
  it('reads repositories and organizations from the repository filter, and events from the types', () => {
    expect(targetsOf({ repositories: ['Octo/Widgets', 'acme/*', '12345', 'bad name'] })).toEqual([
      'octo/widgets',
      'acme',
    ]);
    expect(targetsOf(undefined)).toEqual([]);
    expect(
      eventsOf([
        'github.pull_request_review.submitted',
        'github.check_suite.completed',
        'linear.issue.created',
      ] as never),
    ).toEqual(['pull_request_review', 'check_suite']);
    expect(
      wantedHooks([
        {
          events: ['github.check_suite.completed'] as never,
          watch: false,
          filters: { repositories: ['a/b'] },
        },
        {
          events: ['github.pull_request_review.submitted'] as never,
          watch: false,
          filters: { repositories: ['A/B', 'c/*'] },
        },
        { events: ['github.check_suite.completed'] as never, watch: false },
      ]),
    ).toEqual(
      new Map([
        ['a/b', ['check_suite', 'pull_request_review']],
        ['c', ['pull_request_review']],
      ]),
    );
  });
});

describe('reconciling a token connection webhooks', () => {
  it('delivers every event a watch can receive where a subscription lets its agent follow', () => {
    const watched = wantedHooks([
      {
        events: ['github.pull_request_review.submitted'] as never,
        watch: true,
        filters: { repositories: ['a/b'] },
      },
    ]).get('a/b');
    expect(watched).toEqual(
      expect.arrayContaining([
        'check_suite',
        'issue_comment',
        'pull_request',
        'pull_request_review',
        'pull_request_review_comment',
      ]),
    );
  });

  it('points an existing webhook at the address the deployment has now', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const first = store(subs);
    await open(github, first.tokens).reconcile(ID);
    const moved = store(subs, 'https://moved.example.com');
    moved.saved.hooks = first.saved.hooks;
    // The old address no longer finds it, but its stored id does, and it is pointed anew.
    await open(github, moved.tokens).reconcile(ID);
    expect(github.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    expect(github.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('keeps the webhook a live watch needs after the filters move elsewhere', async () => {
    const github = fakeGitHub();
    const subs = [
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'], watch: true },
    ];
    const { tokens, saved } = store(subs);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    saved.watched = ['Octo/Widgets#42'];
    subs[0].repositories = ['octo/gears'];
    await hooks.reconcile(ID);
    expect(saved.hooks.map((hook) => hook.target).sort()).toEqual(['octo/gears', 'octo/widgets']);
    expect(github.hooks.get('octo/widgets')).toHaveLength(1);
    // Once the watch ends, its repository's webhook goes.
    saved.watched = [];
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
  });

  it('stops changing webhooks the moment its lease is lost, and records nothing', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'octo/gears'] },
    ]);
    saved.lost = true;
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(false);
    expect(github.calls.filter((call) => call.method !== 'GET')).toEqual([]);
    expect(saved.hooks).toEqual([]);
  });

  it('waits for a pass under way before clearing, and says so when it never ends', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    const naps: number[] = [];
    const hooks = gitHubTokenHooks(
      createTokenClient({ host: 'github.com', timeoutMs: 1_000 }, github),
      tokens,
      async (ms) => {
        naps.push(ms);
      },
    );
    await hooks.reconcile(ID);
    saved.leased = true;
    await expect(hooks.clear(ID)).resolves.toBe('busy');
    // Waiting asks the holder for nothing: it is not made to run again.
    expect(saved.again).toBe(false);
    expect(naps.length).toBeGreaterThan(1);
    saved.leased = false;
    await expect(hooks.clear(ID)).resolves.toBe('cleared');
    expect(github.hooks.get('octo/widgets')).toEqual([]);
    // The lease is kept: no pass makes a webhook between the clear and the removal.
    expect(saved.leased).toBe(true);
  });

  it('runs one pass at a time, and once more for a change that arrived while it ran', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const { tokens, saved } = store(subs);
    const hooks = open(github, tokens);
    // Two saves at once: the second finds the lease held and asks the first to run again.
    const both = Promise.all([hooks.reconcile(ID), hooks.reconcile(ID)]);
    subs.push({ events: ['github.check_suite.completed'], repositories: ['octo/gears'] });
    await both;
    expect(saved.leased).toBe(false);
    expect(saved.hooks.map((hook) => hook.target).sort()).toEqual(['octo/gears', 'octo/widgets']);
    expect(github.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
  });

  it('makes one webhook per target with the events its subscriptions need, signed and addressed', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.pull_request_review.submitted'], repositories: ['octo/widgets'] },
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'acme/*'] },
    ]);
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(true);
    const made = github.calls.filter((call) => call.method === 'POST');
    expect(made.map((call) => call.path).sort()).toEqual([
      '/orgs/acme/hooks',
      '/repos/octo/widgets/hooks',
    ]);
    expect(made[0].body).toMatchObject({
      name: 'web',
      active: true,
      config: { url: ADDRESS, content_type: 'json', secret: SECRET, insecure_ssl: '0' },
    });
    expect(saved.hooks).toEqual([
      {
        target: 'octo/widgets',
        id: expect.any(Number),
        events: ['check_suite', 'pull_request_review'],
        status: 'active',
      },
      { target: 'acme', id: expect.any(Number), events: ['check_suite'], status: 'active' },
    ]);
  });

  it('makes nothing twice: a second pass asks and changes nothing, and finds a lost id by address', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    github.calls.length = 0;
    await hooks.reconcile(ID);
    expect(github.calls.map((call) => call.method)).toEqual(['GET']);
    // The stored id is lost: the webhook is found by its address and given its secret again.
    saved.hooks = saved.hooks.map(({ id: _id, ...hook }) => hook);
    github.calls.length = 0;
    await hooks.reconcile(ID);
    expect(github.calls.map((call) => call.method)).toEqual(['GET', 'PATCH']);
    expect(github.hooks.get('octo/widgets')).toHaveLength(1);
  });

  it('makes a webhook deleted at GitHub again, and changes one whose events changed', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const { tokens, saved } = store(subs);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    github.hooks.set('octo/widgets', []);
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/widgets')).toHaveLength(1);
    subs.push({ events: ['github.pull_request_review.submitted'], repositories: ['octo/widgets'] });
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/widgets')?.[0].events).toEqual([
      'check_suite',
      'pull_request_review',
    ]);
    expect(saved.hooks[0].status).toBe('active');
  });

  it('deletes a webhook no subscription needs, and every one when the connection is cleared', async () => {
    const github = fakeGitHub();
    const subs = [
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'octo/gears'] },
    ];
    const { tokens, saved } = store(subs);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    subs[0].repositories = ['octo/widgets'];
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/gears')).toEqual([]);
    expect(saved.hooks.map((hook) => hook.target)).toEqual(['octo/widgets']);
    await expect(hooks.clear(ID)).resolves.toBe('cleared');
    expect(github.hooks.get('octo/widgets')).toEqual([]);
  });

  it('records what GitHub refuses by its reason, and keeps what it knew through an outage', async () => {
    const github = fakeGitHub({ forbidden: ['octo/locked'] });
    const subs = [
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'octo/locked'] },
    ];
    const { tokens, saved } = store(subs);
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(false);
    expect(saved.hooks.find((hook) => hook.target === 'octo/locked')).toEqual({
      target: 'octo/locked',
      events: ['check_suite'],
      status: 'failed',
      error: 'forbidden',
    });
    const id = saved.hooks.find((hook) => hook.target === 'octo/widgets')?.id;
    const down = fakeGitHub({ down: true });
    await expect(open(down, tokens).reconcile(ID)).resolves.toBe(false);
    expect(saved.hooks.find((hook) => hook.target === 'octo/widgets')).toEqual({
      target: 'octo/widgets',
      id,
      events: ['check_suite'],
      status: 'failed',
      error: 'unavailable',
    });
  });

  it('checks the token may manage the webhooks a subscription would need', async () => {
    const { tokens } = store([]);
    await expect(open(fakeGitHub(), tokens).check(ID, ['octo/widgets', 'acme'])).resolves.toBe(
      'ok',
    );
    await expect(
      open(fakeGitHub({ admin: false }), tokens).check(ID, ['octo/widgets']),
    ).resolves.toBe('forbidden');
    await expect(
      open(fakeGitHub({ forbidden: ['acme'] }), tokens).check(ID, ['acme']),
    ).resolves.toBe('forbidden');
    await expect(open(fakeGitHub({ down: true }), tokens).check(ID, ['acme'])).resolves.toBe(
      'unavailable',
    );
    await expect(open(fakeGitHub(), tokens).check('conn_unknown', ['acme'])).resolves.toBe(
      'missing',
    );
  });

  it('names the account a token belongs to, and refuses one GitHub does not accept', async () => {
    const { tokens } = store([]);
    const hooks = open(fakeGitHub(), tokens);
    await expect(hooks.account(TOKEN)).resolves.toEqual({
      ok: true,
      value: { id: '42', name: 'octocat' },
    });
    await expect(hooks.account('wrong')).resolves.toEqual({
      ok: false,
      error: { code: 'credential' },
    });
  });

  it('reconciles each token connection in a renewal pass, while this replica leads', async () => {
    const github = fakeGitHub();
    const { tokens } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    const hooks = gitHubTokenHooks(
      createTokenClient({ host: 'github.com', timeoutMs: 1_000 }, github),
      tokens,
    );
    const renewing = { before: new Date(), intervalMs: 60_000, limit: 10 };
    await expect(hooks.renew({ ...renewing, leads: async () => true })).resolves.toEqual({
      renewed: 1,
      failed: 0,
    });
    await expect(hooks.renew({ ...renewing, leads: async () => false })).resolves.toEqual({
      renewed: 0,
      failed: 0,
    });
  });
});
