import { logger } from '@librechat/data-schemas';
import type { ConnectionHookError, Subscription } from 'librechat-data-provider';
import type { StoredHook } from '@librechat/data-schemas';
import type { Refusal, Renewal, Renewing, TokenHooks, TokenStore } from '../provider';
import type { ListedHook, TokenClient } from './token';
import { readTarget } from './token';
import { entries } from './catalog';
import { GitHubError } from './app';

/** The prefix every GitHub event type the catalog lists carries. */
const PREFIX = 'github.';

/**
 * Where a subscription on a token connection needs webhooks: each repository entry of its
 * repository filter as `owner/name`, and each `owner/*` entry as that owner's organization. A
 * numeric id names no webhook and is left out. Lower-cased: GitHub compares names without case.
 */
export function targetsOf(filters: Subscription['filters']): string[] {
  const targets = new Set<string>();
  for (const entry of filters?.repositories ?? []) {
    const target = entry.endsWith('/*') ? entry.slice(0, -2) : entry;
    const read = readTarget(target);
    if (read == null || (read.name == null && !entry.endsWith('/*'))) continue;
    targets.add(target.toLowerCase());
  }
  return [...targets];
}

/** The GitHub events, as a webhook names them, that a subscription's event types arrive as. */
export function eventsOf(types: readonly string[]): string[] {
  const events = new Set<string>();
  for (const type of types) {
    if (!type.startsWith(PREFIX)) continue;
    const [name] = type.slice(PREFIX.length).split('.');
    if (name) events.add(name);
  }
  return [...events];
}

/** Every GitHub event a watched pull request can send its conversation, as a webhook names it. */
const WATCHED = eventsOf(Object.keys(entries));

/**
 * Each target a connection's subscriptions need a webhook on, with the events it must send. A
 * subscription that lets its agent follow pull requests needs every event a watch can receive,
 * whatever it listens for itself: a watched pull request's conversation takes them all.
 */
export function wantedHooks(
  subscriptions: ReadonlyArray<Pick<Subscription, 'events' | 'filters' | 'watch'>>,
): Map<string, string[]> {
  const wanted = new Map<string, Set<string>>();
  for (const subscription of subscriptions) {
    const events = subscription.watch
      ? [...new Set([...eventsOf(subscription.events), ...WATCHED])]
      : eventsOf(subscription.events);
    if (events.length === 0) continue;
    for (const target of targetsOf(subscription.filters)) {
      const held = wanted.get(target) ?? new Set<string>();
      for (const event of events) held.add(event);
      wanted.set(target, held);
    }
  }
  return new Map([...wanted].map(([target, events]) => [target, [...events].sort()]));
}

/** What a pass that lost its lease throws, to stop before its next change. */
class LostLease extends Error {}

/** A watched item's repository, from its label such as `owner/repo#123`; `null` otherwise. */
function watchedRepository(label: string): string | null {
  const [repo] = label.split('#');
  const read = readTarget(repo);
  return read?.name == null ? null : repo.toLowerCase();
}

/**
 * The webhooks a connection's subscriptions need, with every repository a live watch follows:
 * a watch keeps receiving whatever its subscription's filters say now, so its repository keeps
 * a webhook delivering everything a watch can receive until the watch ends.
 */
export function withWatched(
  wanted: Map<string, string[]>,
  labels: readonly string[],
): Map<string, string[]> {
  const next = new Map(wanted);
  for (const label of labels) {
    const repo = watchedRepository(label);
    if (repo == null) continue;
    const owner = repo.split('/')[0];
    // An organization's webhook already delivers for every repository of it.
    if (next.has(owner) && WATCHED.every((event) => next.get(owner)?.includes(event))) continue;
    next.set(repo, [...new Set([...(next.get(repo) ?? []), ...WATCHED])].sort());
  }
  return next;
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

/** A refusal as a webhook's error; an authorization code is no refusal a token can get. */
function errorOf(code: Refusal): ConnectionHookError {
  if (code === 'code') return 'credential';
  return code;
}

/** What asking GitHub about one target ended in: its value, its refusal, or an outage. */
type Asked<T> = { ok: true; value: T } | { ok: false; error: ConnectionHookError };

async function ask<T>(
  call: () => Promise<{ ok: true; value: T } | { ok: false; error: { code: Refusal } }>,
): Promise<Asked<T>> {
  try {
    const reply = await call();
    return reply.ok ? reply : { ok: false, error: errorOf(reply.error.code) };
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    logger.warn('[events] GitHub could not be asked about a token connection webhook', {
      code: error.code,
      ...(error.status != null && { status: error.status }),
    });
    return { ok: false, error: 'unavailable' };
  }
}

/**
 * A token connection's webhooks kept in line with its subscriptions: one webhook on each
 * repository or organization a subscription filters for, delivering the events every
 * subscription there listens for, posting to the connection's own address and signed with its
 * secret. A webhook no subscription needs any more is deleted.
 *
 * Reconciling is idempotent: a webhook is found again by the id stored for it, or by its address
 * when that is lost, so one deleted at GitHub is made again and none is made twice. What GitHub
 * refused is stored with its reason and asked again on the next pass; an outage keeps what was
 * known. Nothing here logs a token, a secret or a response body.
 */
export function gitHubTokenHooks(
  client: TokenClient,
  store: TokenStore,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): TokenHooks & {
  renew: (renewing: Renewing) => Promise<Renewal>;
} {
  /** The webhook GitHub holds for this connection on a target: by its stored id, else its URL. */
  function ours(listed: ListedHook[], stored: StoredHook | undefined, url: string) {
    return (
      (stored?.id != null && listed.find((hook) => hook.id === stored.id)) ||
      listed.find((hook) => hook.url === url)
    );
  }

  async function place(
    token: string,
    target: string,
    events: string[],
    stored: StoredHook | undefined,
    spec: { url: string; secret: string },
  ): Promise<StoredHook> {
    const failed = (error: ConnectionHookError): StoredHook => ({
      target,
      ...(stored?.id != null && { id: stored.id }),
      events,
      status: 'failed',
      error,
    });
    const listed = await ask(() => client.hooks(token, target));
    if (!listed.ok) return failed(listed.error);
    const found = ours(listed.value, stored, spec.url);
    if (found) {
      // Asked to match every time it is found by address alone: its secret may be an old one.
      // Also when it posts elsewhere: the deployment's address changed since it was made.
      if (!same(found.events, events) || stored?.id !== found.id || found.url !== spec.url) {
        const updated = await ask(() =>
          client.update(token, target, found.id, { ...spec, events }),
        );
        if (!updated.ok) return failed(updated.error);
      }
      return { target, id: found.id, events, status: 'active' };
    }
    const made = await ask(() => client.create(token, target, { ...spec, events }));
    if (!made.ok) return failed(made.error);
    return { target, id: made.value, events, status: 'active' };
  }

  /**
   * One pass at a time per connection, across replicas: a pass that cannot take the lease asks
   * the one holding it to run again, so a change it was started for is never lost, and two
   * passes never write over each other's webhook ids.
   */
  async function reconcile(id: string): Promise<boolean> {
    const lease = await store.lease(id);
    if (lease == null) {
      return true;
    }
    let ok = true;
    let again = true;
    try {
      while (again) {
        ok = await pass(id, lease);
        again = await store.settled(id, lease);
      }
    } catch (error) {
      if (error instanceof LostLease) return false;
      await store.settled(id, lease).catch(() => undefined);
      throw error;
    }
    return ok;
  }

  /**
   * One pass under `lease`. It extends the lease before each change it asks GitHub for, and
   * stops as soon as the lease is lost: a pass that ran past it never changes or records a
   * webhook another holder, or a removal, has taken over.
   */
  async function pass(id: string, lease: string): Promise<boolean> {
    const held = await store.held(id);
    if (held == null || held.connection.status !== 'active') {
      return true;
    }
    const [subscriptions, watched] = await Promise.all([
      store.wanted(held.connection),
      store.watched(held.connection),
    ]);
    const wanted = withWatched(wantedHooks(subscriptions), watched);
    const spec = { url: store.ingress(id), secret: held.secret };
    const stored = new Map(held.hooks.map((hook) => [hook.target, hook]));
    const fence = async () => {
      if (!(await store.extend(id, lease))) throw new LostLease();
    };
    const next: StoredHook[] = [];
    for (const [target, events] of wanted) {
      await fence();
      next.push(await place(held.token, target, events, stored.get(target), spec));
    }
    for (const hook of held.hooks) {
      if (wanted.has(hook.target) || hook.id == null) continue;
      await fence();
      const removed = await ask(() => client.remove(held.token, hook.target, hook.id as number));
      // Kept to be removed on a later pass when GitHub could not be asked; dropped otherwise,
      // since a token that may not remove it cannot be made to.
      if (!removed.ok && (removed.error === 'unavailable' || removed.error === 'limited')) {
        next.push({ ...hook, status: 'failed', error: removed.error });
      }
    }
    if (!(await store.hooked(id, next, lease))) throw new LostLease();
    return next.every((hook) => hook.status === 'active');
  }

  async function check(
    id: string,
    targets: readonly string[],
  ): Promise<'ok' | Refusal | 'unavailable'> {
    const held = await store.held(id);
    if (held == null) return 'missing';
    for (const target of targets) {
      const read = readTarget(target);
      if (read == null) return 'missing';
      if (read.name != null) {
        const repo = await ask(() => client.repository(held.token, target));
        if (!repo.ok) return repo.error === 'unavailable' ? 'unavailable' : toRefusal(repo.error);
        if (!repo.value.admin) return 'forbidden';
        continue;
      }
      // An organization's webhooks can be listed only by who may manage them.
      const listed = await ask(() => client.hooks(held.token, target));
      if (!listed.ok) {
        return listed.error === 'unavailable' ? 'unavailable' : toRefusal(listed.error);
      }
    }
    return 'ok';
  }

  /** How long a removal waits for a pass under way, in tries a second apart. */
  const WAITS = 15;

  async function clear(id: string): Promise<'cleared' | 'left' | 'busy'> {
    // Held, never handed back: the record is removed next, and a lease it leaves lapses.
    let held: string | null = null;
    for (let tries = 0; held == null && tries < WAITS; tries++) {
      held = await store.lease(id, false);
      if (held == null) await sleep(1000);
    }
    if (held == null) return 'busy';
    const found = await store.held(id);
    if (found == null) return 'cleared';
    let left = false;
    for (const hook of found.hooks) {
      if (hook.id == null) continue;
      const removed = await ask(() => client.remove(found.token, hook.target, hook.id as number));
      if (!removed.ok) left = true;
    }
    return left ? 'left' : 'cleared';
  }

  async function renew(renewing: Renewing): Promise<Renewal> {
    const done: Renewal = { renewed: 0, failed: 0 };
    for (const connection of await store.tokens(renewing.limit)) {
      if (!(await renewing.leads())) break;
      try {
        if (await reconcile(connection.id)) done.renewed += 1;
        else done.failed += 1;
      } catch (error) {
        done.failed += 1;
        logger.error('[events] a token connection webhooks pass failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return done;
  }

  return {
    async account(token) {
      const reply = await client.account(token);
      return reply.ok
        ? { ok: true, value: { id: reply.value.id, name: reply.value.login } }
        : reply;
    },
    targets: targetsOf,
    check,
    reconcile,
    clear,
    renew,
  };
}

function toRefusal(error: Exclude<ConnectionHookError, 'unavailable'>): Refusal {
  return error;
}
