/**
 * Short-lived memory of who is signed in and what they may do.
 *
 * Every authenticated request used to reload the user (5 queries) and then check permissions
 * (2 more, one after the other): about a second per request against a remote database. Both now
 * come from here for a few seconds. Any write to the tables they're built from clears it
 * (see the Prisma middleware in PrismaService), so a permission change, a password change or
 * a deactivation still takes effect on the very next request.
 *
 * Requests that arrive together (a page load fires ~20) share a single load instead of each
 * running its own: with a 5-connection pool, twenty copies of the same five queries queue
 * every other request behind them.
 */
const TTL_MS = 15_000;
const MAX_ENTRIES = 5_000;

type Entry = { at: number; value: unknown };
const store = new Map<string, Entry>();
/** Loads already running, so requests that arrive together share one trip to the database. */
const inflight = new Map<string, Promise<unknown>>();
/** Bumped by clear(), so a load that started before a write can't store a stale result. */
let generation = 0;

/** Models whose rows make up a signed-in user or their access. */
export const AUTH_MODELS = new Set(['User', 'Student', 'Parent', 'Teacher', 'SchoolAdmin', 'StaffPermission']);

export const authCache = {
  async get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = store.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;
    const running = inflight.get(key);
    if (running) return running as Promise<T>;
    const startedAt = generation;
    const p = load()
      .then((value) => {
        if (startedAt === generation) {
          if (store.size >= MAX_ENTRIES) store.clear();
          store.set(key, { at: Date.now(), value });
        }
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === p) inflight.delete(key);
      });
    inflight.set(key, p);
    return p;
  },
  clear() {
    generation += 1;
    store.clear();
    inflight.clear();
  },
};
