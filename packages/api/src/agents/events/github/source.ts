import { logger } from '@librechat/data-schemas';
import type { Actors, Admission, Source, SourceDeps, TokenStore, Watching } from '../provider';
import type { GitHubSettings } from './settings';
import type { TokenClient } from './token';
import { gitHubWatching, parsePullRequest } from './watch';
import { GitHubError, createApp } from './app';
import { createAccessCheck } from '../access';
import { createTokenClient } from './token';
import { gitHubTokenHooks } from './hooks';
import { gitHubAccess } from './access';
import { gitHubSetup } from './setup';
import { itemKey } from '../item';

/** A connection id as the store issues it: a token connection is addressed and stored by it. */
export const CONNECTION_ID = /^conn_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether a token connection's webhooks cover a repository: one on the repository itself, or
 * on its owner's organization, that GitHub holds or is about to be made.
 */
function covers(hooks: ReadonlyArray<{ target: string; status: string }>, repo: string): boolean {
  const name = repo.toLowerCase();
  const owner = name.split('/')[0];
  return hooks.some(
    (hook) => hook.status !== 'failed' && (hook.target === name || hook.target === owner),
  );
}

/** Write access asked with a token connection's own token. */
function tokenAccess(client: TokenClient, store: TokenStore, ttlMs: number, deps: SourceDeps) {
  return createAccessCheck(
    async (installation, repo, login) => {
      const held = await store.held(String(installation));
      if (held == null) return null;
      try {
        const reply = await client.writes(held.token, repo, login);
        return reply.ok ? reply.value : null;
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        logger.warn('[agents:events] GitHub write access could not be checked with a token', {
          code: error.code,
          ...(error.status != null && { status: error.status }),
        });
        return null;
      }
    },
    {
      ttlMs,
      ...(deps.now && { now: deps.now }),
      key: (installation, repo, login) =>
        `${installation}\n${repo.toLowerCase()}\n${login.toLowerCase()}`,
    },
  );
}

/** Following a pull request through a token connection: its webhooks must cover the repository. */
function tokenWatching(client: TokenClient, store: TokenStore): Watching {
  return {
    async find(installation, reference) {
      const ref = parsePullRequest(reference);
      const held = ref == null ? null : await store.held(installation);
      if (ref == null || held == null || !covers(held.hooks, ref.repo)) {
        return { ok: false, error: { code: 'missing' } };
      }
      const found = await client.repository(held.token, ref.repo);
      if (!found.ok) return found;
      const { id, name, url } = found.value;
      return {
        ok: true,
        value: {
          item: itemKey({ provider: 'github', kind: 'pr', repo: id, number: ref.number }),
          label: `${name}#${ref.number}`,
          ...(url != null && { url: `${url}/pull/${ref.number}` }),
        },
      };
    },
  };
}

/**
 * GitHub as a deployment with these settings can ask it. The deployment's app, when one is
 * configured: one client, so its tokens are reused, one set of access answers, and one webhook
 * secret for every install, whose verified body names the install. And token connections, when
 * the source is opened with where they are kept: each is addressed by its own id, signs its
 * webhooks with a secret of its own, and is asked about with its own token.
 */
export function openGitHub(settings: GitHubSettings, deps: SourceDeps): Source {
  const app =
    settings.app &&
    createApp(settings.app, { fetch: deps.fetch, ...(deps.now && { now: deps.now }) });
  const check =
    app &&
    gitHubAccess(app, {
      ttlMs: settings.accessTtlMs,
      ...(deps.now && { now: deps.now }),
    });
  const store = deps.tokens;
  const client =
    store && createTokenClient({ host: settings.host, timeoutMs: settings.timeoutMs }, deps);
  const hooks = client && store && gitHubTokenHooks(client, store, deps.sleep);
  const byToken = client && store && tokenAccess(client, store, settings.accessTtlMs, deps);
  const tokenWatch = client && store && tokenWatching(client, store);
  const appWatch = app && gitHubWatching(app);
  const admission: Admission | null = settings.secret ? { secrets: [settings.secret] } : null;
  const isToken = (installation: number | string) => CONNECTION_ID.test(String(installation));

  const actors: Actors | undefined =
    check || byToken
      ? async (installation, scope, actor) => {
          const asked = isToken(installation) ? byToken : check;
          return asked ? asked(installation, scope, actor) : 'unknown';
        }
      : undefined;
  const watch: Watching | undefined =
    appWatch || tokenWatch
      ? {
          find: (installation, reference) => {
            const found = isToken(installation) ? tokenWatch : appWatch;
            return found
              ? found.find(installation, reference)
              : Promise.resolve({ ok: false, error: { code: 'missing' } });
          },
        }
      : undefined;

  return {
    async admit({ address }) {
      if (address == null) return admission;
      if (!CONNECTION_ID.test(address) || deps.secrets == null) return null;
      const held = await deps.secrets(address);
      if (
        held == null ||
        held.connection.kind !== 'github_token' ||
        held.connection.status !== 'active' ||
        held.secrets.length === 0
      ) {
        return null;
      }
      return { secrets: held.secrets, connection: held.connection };
    },
    ...(app && {
      async install(installation: string) {
        const answer = await app.installation(Number(installation));
        if (answer.ok) {
          return answer.value.suspended ? 'suspended' : 'active';
        }
        if (answer.error.code !== 'missing') {
          throw new Error(`The installation lookup was refused: ${answer.error.code}`);
        }
        return 'removed';
      },
      redelivery: {
        deliveries: (cursor?: string) => app.deliveries(cursor),
        redeliver: (id: string) => app.redeliver(id),
      },
    }),
    ...(actors && { actors }),
    ...(watch && { watch }),
    ...(hooks && { renew: hooks.renew, tokens: hooks }),
    // An install is bound with the app's OAuth client, so without one nothing can be set up.
    ...(app &&
      settings.app?.client && {
        setup: gitHubSetup(app, { host: settings.app.host, client: settings.app.client }),
      }),
  };
}
