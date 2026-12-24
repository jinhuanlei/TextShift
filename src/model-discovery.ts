import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { Connection, connectionParts, sameConnection } from "./model-list";
import type { ModelInfo } from "./service";

export const cacheTTL = 24 * 60 * 60 * 1000;
export const draftDelay = 500;
const recentLimit = 5;
const cacheKey = (id: string) => "model-cache:" + id;
const recentKey = (id: string) => "model-recent:" + id;
// A per-process secret, so that a fingerprint cannot be matched against guessed keys.
const fingerprintSecret = randomBytes(32);

// Unknown fields are stripped, so nothing beyond model metadata reaches storage.
const modelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  capability: z.enum(["text", "unsupported", "unknown"]).optional(),
  lifecycle: z.enum(["active", "deprecated", "retired", "unknown"]).optional(),
});
const entrySchema = z.object({ revision: z.string(), fetchedAt: z.number(), models: z.array(modelSchema) });
const recentSchema = z.object({ revision: z.string(), ids: z.array(z.string()) });
type Entry = { fetchedAt: number; models: ModelInfo[] };

export type ModelDependencies = {
  discover: (provider: Connection, signal: AbortSignal) => Promise<ModelInfo[]>;
  describe: (error: unknown) => string;
  now: () => number;
  storage: {
    getItem: (key: string) => Promise<unknown>;
    setItem: (key: string, value: string) => Promise<void>;
    removeItem: (key: string) => Promise<void>;
  };
};

/** Only an unchanged saved service may use persistent storage. Drafts stay in memory. */
export function persistentScope(draft: Connection, saved?: Connection) {
  return saved?.id && saved.revision && sameConnection(draft, saved)
    ? { id: saved.id, revision: saved.revision }
    : undefined;
}

type Scope = ReturnType<typeof persistentScope>;
type Flight = { id?: string; promise: Promise<Entry>; controller: AbortController; waiting: number };

export function createModelStore(deps: ModelDependencies) {
  // Connections are identified by opaque fingerprints. None of these maps is ever serialized.
  const memory = new Map<string, Entry & { id?: string }>();
  const flights = new Map<string, Flight>();
  const latest = new Map<string, string>();
  const deleted = new Set<string>();
  let writes: Promise<unknown> = Promise.resolve();

  // Writes run in order, so a deletion cannot be overtaken by an earlier write.
  function enqueue(write: () => Promise<void>) {
    const next = writes.then(write);
    writes = next.catch(() => {});
    return next;
  }

  async function read<T>(key: string, schema: z.ZodType<T>) {
    try {
      const raw = await deps.storage.getItem(key);
      return typeof raw === "string" ? schema.parse(JSON.parse(raw)) : undefined;
    } catch {
      return undefined;
    }
  }

  function fingerprint(draft: Connection, saved?: Connection) {
    const scope = persistentScope(draft, saved);
    // The draft identity keeps accounts with equal details apart, even with unsaved edits.
    const parts = [...connectionParts(draft), draft.id, draft.revision, saved?.id, saved?.revision, !!scope];
    return createHmac("sha256", fingerprintSecret).update(JSON.stringify(parts)).digest("hex");
  }

  async function cached(key: string, scope: Scope): Promise<Entry | undefined> {
    const known = memory.get(key);
    if (known || !scope) return known;
    const entry = await read(cacheKey(scope.id), entrySchema);
    if (!entry || entry.revision !== scope.revision || deleted.has(scope.id)) return undefined;
    return { fetchedAt: entry.fetchedAt, models: entry.models };
  }

  function start(key: string, draft: Connection, scope: Scope) {
    const controller = new AbortController();
    if (scope) latest.set(scope.id, scope.revision);
    const run = async () => {
      const found = await deps.discover(draft, controller.signal);
      controller.signal.throwIfAborted();
      const unique = new Map(found.map((model) => [model.id, modelSchema.parse(model)]));
      const entry = { fetchedAt: deps.now(), models: [...unique.values()] };
      memory.set(key, { ...entry, id: scope?.id });
      if (scope)
        await enqueue(async () => {
          if (deleted.has(scope.id) || latest.get(scope.id) !== scope.revision) return;
          await deps.storage.setItem(
            cacheKey(scope.id),
            JSON.stringify({ revision: scope.revision, ...entry }),
          );
        }).catch(() => {}); // The list is still good when it cannot be cached.
      return entry;
    };
    const flight: Flight = { id: scope?.id, controller, waiting: 0, promise: run() };
    flights.set(key, flight);
    void flight.promise
      .catch(() => {})
      .finally(() => {
        if (flights.get(key) === flight) flights.delete(key);
      });
    return flight;
  }

  /** Shares one request per connection. It is aborted only when the last caller leaves. */
  function fetchModels(draft: Connection, saved: Connection | undefined, signal: AbortSignal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    const key = fingerprint(draft, saved);
    const flight = flights.get(key) ?? start(key, draft, persistentScope(draft, saved));
    flight.waiting++;
    return new Promise<Entry>((resolve, reject) => {
      const leave = () => {
        if (--flight.waiting === 0) {
          flight.controller.abort();
          if (flights.get(key) === flight) flights.delete(key);
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      flight.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
    });
  }

  async function recent(draft: Connection, saved?: Connection) {
    const scope = persistentScope(draft, saved);
    if (!scope) return [];
    const entry = await read(recentKey(scope.id), recentSchema);
    return entry?.revision === scope.revision && !deleted.has(scope.id) ? entry.ids : [];
  }

  /** Call after a successful generation with a saved service. */
  function recordRecent({ id, revision }: Connection, model: string) {
    if (!id || !revision) return Promise.resolve();
    return enqueue(async () => {
      if (deleted.has(id)) return;
      const entry = await read(recentKey(id), recentSchema);
      const old = entry?.revision === revision ? entry.ids : [];
      const ids = [model, ...old.filter((item) => item !== model)].slice(0, recentLimit);
      await deps.storage.setItem(recentKey(id), JSON.stringify({ revision, ids }));
    });
  }

  /** For service deletion. The ID is never cached again in this process. */
  function clear(id: string) {
    deleted.add(id);
    for (const [key, entry] of memory) if (entry.id === id) memory.delete(key);
    for (const [key, flight] of flights) {
      if (flight.id !== id) continue;
      flight.controller.abort();
      flights.delete(key);
    }
    return enqueue(async () => {
      await deps.storage.removeItem(cacheKey(id));
      await deps.storage.removeItem(recentKey(id));
    });
  }

  return { deps, fingerprint, cached, fetchModels, recent, recordRecent, clear };
}

export type ModelStore = ReturnType<typeof createModelStore>;

export type Discovery = {
  /** Opaque connection fingerprint, valid only within this process. */
  key?: string;
  models?: ModelInfo[];
  fetchedAt?: number;
  recent: string[];
  loading: boolean;
  error?: string;
};

export const idle: Discovery = { recent: [], loading: false };

/** One picker's view of the store. Compatible with useSyncExternalStore. */
export function createModelController(store: ModelStore, delay = draftDelay) {
  let state = idle;
  let target: { draft: Connection; saved?: Connection } | undefined;
  let current: AbortController | undefined;
  const listeners = new Set<() => void>();

  function patch(change: Partial<Discovery>) {
    state = { ...state, ...change };
    listeners.forEach((listener) => listener());
  }

  async function load(force: boolean) {
    if (!target) return;
    const { draft, saved } = target;
    const controller = new AbortController();
    current?.abort();
    current = controller;
    const { signal } = controller;
    patch({ loading: true, error: undefined });
    try {
      if (!force) {
        const scope = persistentScope(draft, saved);
        const [entry, recent] = await Promise.all([
          store.cached(state.key!, scope),
          store.recent(draft, saved),
        ]);
        if (signal.aborted) return;
        patch({ ...entry, recent });
        const age = entry && store.deps.now() - entry.fetchedAt;
        if (age !== undefined && age >= 0 && age < cacheTTL) return patch({ loading: false });
        // Coalesce edits to an unsaved connection before sending anything.
        if (!scope && delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (signal.aborted) return;
      }
      const { models, fetchedAt } = await store.fetchModels(draft, saved, signal);
      if (!signal.aborted) patch({ models, fetchedAt, loading: false });
    } catch (error) {
      // The last successful list and its time stay on screen.
      if (!signal.aborted) patch({ loading: false, error: store.deps.describe(error) });
    }
  }

  function close() {
    current?.abort();
    target = undefined;
    state = idle;
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Pass undefined while the connection is incomplete. */
    open(draft: Connection | undefined, saved?: Connection) {
      const key = draft && store.fingerprint(draft, saved);
      if (key === state.key) return Promise.resolve();
      close();
      if (!draft) {
        patch({});
        return Promise.resolve();
      }
      target = { draft, saved };
      state = { ...idle, key };
      return load(false);
    },
    refresh: () => load(true),
    close,
  };
}
