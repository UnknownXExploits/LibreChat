import { randomBytes } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { ConnectionError, PermissionBits, connectionTokenSchema } from 'librechat-data-provider';
import type {
  ConnectionErrorCode,
  ConnectionRemoved,
  AdminConnection,
  Connection,
} from 'librechat-data-provider';
import type { Connections, Subscriptions, Watches } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { TokenHooks, TokenStore } from './provider';
import type { EventsConfigSource } from './settings';
import type { ConnectionSharing } from './sharing';
import type { ServerRequest } from '~/types/http';
import type { TokenUpkeep } from './handlers';
import type { Providers } from './providers';
import { getSafeErrorMetadata } from '~/utils/errors';
import { ProviderError } from './provider';
import { eventSettings } from './settings';

/** A connection id as the store issues it: anything else names nothing and is not looked up. */
const ID = /^conn_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface TokenHandlersDeps {
  /** The caller's tenant's connections; the store never reads or writes another tenant's. */
  connections: Pick<Connections, 'token' | 'get' | 'remove'>;
  /** The deployment's configuration, read per request so a reload applies. */
  getAppConfig: () => Promise<EventsConfigSource | null | undefined>;
  env: Readonly<Record<string, string | undefined>>;
  /** The listed providers, opened with where token connections are kept. */
  providers: Pick<Providers, 'get'>;
  /**
   * Connections as shared credentials: a token connection is owned by whoever added it and
   * shared with nobody else, and only a holder of its delete bit may remove it.
   */
  sharing: Pick<ConnectionSharing, 'describe' | 'welcome' | 'forget'>;
}

function refuse(res: Response, status: number, code: ConnectionErrorCode, error: string) {
  return res.status(status).json({ error, code });
}

function view(connection: Connection): AdminConnection {
  return {
    id: connection.id,
    provider: connection.provider,
    installation: connection.installation,
    account: { id: connection.account.id, name: connection.account.name },
    status: connection.status,
    createdBy: connection.createdBy,
    ...(connection.kind != null && { kind: connection.kind }),
    ...(connection.name != null && { name: connection.name }),
    hooks: [],
  };
}

/**
 * GitHub token connections, for anyone the agent events permission lets set events up: adding
 * one with their own token, and removing one they may delete. The routes check the permission;
 * every read and write here is the caller's own tenant's.
 *
 * The token is checked with GitHub, stored encrypted and never returned, logged or audited.
 * The connection's webhooks are made by the reconcile its subscriptions start, signed with a
 * secret made here that only the store and GitHub ever hold.
 */
export function createTokenHandlers(deps: TokenHandlersDeps): {
  create: (req: ServerRequest, res: Response) => Promise<Response>;
  remove: (req: ServerRequest, res: Response) => Promise<Response>;
  /**
   * Deletes the webhooks a token connection made, for a removal made another way, such as by
   * an operator: `false` while a reconcile under way holds the connection, so the removal is to
   * be tried again. One GitHub could not delete is logged by the connection's id and left.
   */
  clear: (connection: Pick<Connection, 'id' | 'kind'>) => Promise<boolean>;
} {
  /**
   * GitHub's token connections as the deployment has them now, and whether a new one may be
   * added: the deployment lists the `github_token` kind. `null` while events are off or GitHub
   * cannot be opened.
   */
  async function opened(): Promise<{ hooks: TokenHooks; offered: boolean } | null> {
    const config = await deps.getAppConfig();
    const settings = eventSettings(config?.endpoints?.agents?.events, deps.env);
    const hooks = settings == null ? null : deps.providers.get('github', settings)?.tokens;
    return hooks == null ? null : { hooks, offered: settings?.github?.tokens === true };
  }

  async function create(req: ServerRequest, res: Response): Promise<Response> {
    const user = req.user;
    if (!user?.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const parsed = connectionTokenSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid token connection');
    }
    try {
      const available = await opened();
      if (available == null) {
        return refuse(res, 503, ConnectionError.unconfigured, 'Events are not set up');
      }
      if (!available.offered) {
        return refuse(res, 403, ConnectionError.kind, 'Token connections are not offered');
      }
      const account = await available.hooks.account(parsed.data.token);
      if (!account.ok) {
        return account.error.code === 'limited'
          ? refuse(res, 429, ConnectionError.unavailable, 'GitHub is limiting requests')
          : refuse(res, 400, ConnectionError.token, 'GitHub does not accept the token');
      }
      const connection = await deps.connections.token({
        account: account.value,
        token: parsed.data.token,
        secret: randomBytes(32).toString('hex'),
        ...(parsed.data.name != null && { name: parsed.data.name }),
        createdBy: user.id,
      });
      await deps.sharing.welcome(connection);
      logger.info(`[events] token connection ${connection.id} added`);
      return res.status(201).json(view(connection));
    } catch (error) {
      if (error instanceof ProviderError) {
        logger.warn('[events] GitHub could not be asked about a token', {
          code: error.code,
          ...(error.status != null && { status: error.status }),
        });
        return refuse(res, 503, ConnectionError.unavailable, 'GitHub is not reachable');
      }
      logger.error('[events] a token connection could not be added', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Failed to add the token connection' });
    }
  }

  async function remove(req: ServerRequest, res: Response): Promise<Response> {
    const user = req.user;
    if (!user?.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { id = '' } = req.params as { id?: string };
    if (!ID.test(id)) {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid connection id');
    }
    try {
      const connection = await deps.connections.get(id);
      const [access] =
        connection?.kind === 'github_token'
          ? await deps.sharing.describe([connection], {
              id: user.id,
              ...(user.role != null && { role: user.role }),
              ...(user.tenantId != null && { tenantId: user.tenantId }),
            })
          : [null];
      // One the caller may not see answers as one that does not exist.
      if (connection == null || access == null) {
        return refuse(res, 404, ConnectionError.missing, 'Connection not found');
      }
      if ((access.permissions & PermissionBits.DELETE) === 0) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      // Its webhooks first: once the record is gone, nothing knows to delete them.
      if (!(await clear(connection))) {
        return refuse(res, 409, ConnectionError.unavailable, 'Its webhooks are being updated');
      }
      if (!(await deps.connections.remove(connection.id))) {
        return refuse(res, 404, ConnectionError.missing, 'Connection not found');
      }
      await deps.sharing.forget(connection);
      const body: ConnectionRemoved = { id: connection.id, removed: true };
      return res.status(200).json(body);
    } catch (error) {
      logger.error('[events] a token connection could not be removed', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Failed to remove the connection' });
    }
  }

  async function clear(connection: Pick<Connection, 'id' | 'kind'>): Promise<boolean> {
    if (connection.kind !== 'github_token') return true;
    try {
      const available = await opened();
      const done = available == null ? 'left' : await available.hooks.clear(connection.id);
      if (done === 'busy') return false;
      if (done === 'cleared') return true;
    } catch (error) {
      logger.warn('[events] a token connection webhooks could not be cleared', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    logger.warn(`[events] token connection ${connection.id} left webhooks at GitHub`);
    return true;
  }

  return { create, remove, clear };
}

export interface TokenUpkeepDeps {
  getAppConfig: () => Promise<EventsConfigSource | null | undefined>;
  env: Readonly<Record<string, string | undefined>>;
  /** The listed providers, opened with where token connections are kept. */
  providers: Pick<Providers, 'get'>;
}

/**
 * What saving a subscription on a token connection asks of GitHub: whether its token may make
 * the webhooks the subscription's repository filter needs, and making them now rather than on
 * the next reconcile pass. A reconcile started here that fails is left to that pass.
 */
export function createTokenUpkeep(deps: TokenUpkeepDeps): TokenUpkeep {
  async function hooks(): Promise<TokenHooks | null> {
    const config = await deps.getAppConfig();
    const settings = eventSettings(config?.endpoints?.agents?.events, deps.env);
    return settings == null ? null : (deps.providers.get('github', settings)?.tokens ?? null);
  }

  return {
    async check(connection, filters) {
      const found = await hooks();
      if (found == null) return 'unavailable';
      const targets = found.targets(filters ?? undefined);
      if (targets.length === 0) return 'repositories';
      const answer = await found.check(connection.id, targets);
      if (answer === 'ok' || answer === 'unavailable') return answer;
      return answer === 'limited' ? 'unavailable' : 'forbidden';
    },
    changed(connection) {
      void hooks()
        .then((found) => found?.reconcile(connection))
        .catch((error: unknown) =>
          logger.warn('[events] a token connection webhooks reconcile was left to the next pass', {
            error: error instanceof Error ? error.name : 'unknown',
          }),
        );
    },
  };
}

/**
 * Where token connections are kept, from the connection and subscription stores: what the
 * GitHub source asks with a token, and what a token connection's webhooks must deliver. A
 * webhook posts to the connection's own address at the receiver, on `DOMAIN_SERVER`.
 */
export function createTokenStore(deps: {
  connections: Pick<Connections, 'held' | 'hooked' | 'tokens' | 'lease' | 'extend' | 'settled'>;
  subscriptions: Pick<Subscriptions, 'listening'>;
  watches: Pick<Watches, 'labels'>;
  env: Readonly<Record<string, string | undefined>>;
}): TokenStore {
  const origin = (deps.env.DOMAIN_SERVER || 'http://localhost:3080').replace(/\/+$/, '');
  return {
    held: (id) => deps.connections.held(id),
    hooked: (id, hooks, lease) => deps.connections.hooked(id, hooks, lease),
    tokens: (limit) => deps.connections.tokens(limit),
    wanted: (connection) => deps.subscriptions.listening(connection),
    watched: (connection) => deps.watches.labels(connection),
    lease: (id, ask) => deps.connections.lease(id, ask),
    extend: (id, lease) => deps.connections.extend(id, lease),
    settled: (id, lease) => deps.connections.settled(id, lease),
    ingress: (id) => `${origin}/api/agents/events/in/github/${id}`,
  };
}
