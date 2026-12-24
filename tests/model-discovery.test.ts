import test from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { cacheTTL, createModelController, createModelStore } from "../src/model-discovery";
import type { Connection } from "../src/model-list";
import type { ModelInfo } from "../src/service";

const account: Connection = {
  id: "work",
  revision: "r1",
  kind: "Custom",
  base: "https://secret-host.test/v1",
  apiKey: "sk-secret",
};

type Call = {
  provider: Connection;
  signal: AbortSignal;
  resolve: (models: ModelInfo[]) => void;
  reject: (error: Error) => void;
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const data = new Map<string, string>();
  const calls: Call[] = [];
  const writes: string[] = [];
  const clock = { now: 1_000_000 };
  const failing = { write: false };
  const store = createModelStore({
    // Deliberately ignores abort, like a response that was already on its way.
    discover: (provider, signal) =>
      new Promise((resolve, reject) => calls.push({ provider, signal, resolve, reject })),
    describe: (error) => (error as Error).message,
    now: () => clock.now,
    storage: {
      getItem: async (key) => data.get(key),
      setItem: async (key, value) => {
        if (failing.write) throw new Error("disk full");
        writes.push(value);
        data.set(key, value);
      },
      removeItem: async (key) => void data.delete(key),
    },
  });
  const controller = () => createModelController(store, 0);
  return { store, data, calls, writes, clock, failing, controller };
}

async function answer(call: Call | undefined, ...ids: string[]) {
  call!.resolve(ids.map((id) => ({ id })));
  await settle();
}

const ids = (view: { snapshot: () => { models?: ModelInfo[] } }) => view.snapshot().models?.map((m) => m.id);

async function filled() {
  const h = harness();
  const view = h.controller();
  void view.open(account, account);
  await settle();
  await answer(h.calls[0], "a", "a", "b");
  return { ...h, view };
}

test("A fresh list is reused for 23h59m, then shown while refreshing at 24h", async () => {
  const h = await filled();
  assert.deepEqual(ids(h.view), ["a", "b"]);
  h.clock.now += cacheTTL - 60_000;
  const fresh = h.controller();
  await fresh.open(account, account);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(ids(fresh), ["a", "b"]);
  h.clock.now += 60_000;
  const stale = h.controller();
  void stale.open(account, account);
  await settle();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(ids(stale), ["a", "b"]);
  assert.equal(stale.snapshot().loading, true);
  await answer(h.calls[1], "c");
  assert.deepEqual(ids(stale), ["c"]);
});

test("Manual refresh ignores age, a failure keeps the list and time, and an empty success replaces it", async () => {
  const h = await filled();
  const { fetchedAt } = h.view.snapshot();
  h.clock.now += 10;
  void h.view.refresh();
  h.calls[1]!.reject(new Error("Access denied."));
  await settle();
  assert.equal(h.view.snapshot().error, "Access denied.");
  assert.equal(h.view.snapshot().fetchedAt, fetchedAt);
  assert.deepEqual(ids(h.view), ["a", "b"]);
  void h.view.refresh();
  await answer(h.calls[2]);
  assert.deepEqual(ids(h.view), []);
  assert.equal(h.view.snapshot().error, undefined);
  assert.match(h.data.get("model-cache:work")!, /"models":\[\]/);
});

test("Storage holds no key or URL, and a failed write keeps the discovered list", async () => {
  const h = await filled();
  await h.store.recordRecent(account, "b");
  await h.store.recordRecent(account, "a");
  assert.deepEqual(await h.store.recent(account, account), ["a", "b"]);
  assert.doesNotMatch(h.writes.join() + [...h.data.keys()].join(), /secret/);
  h.failing.write = true;
  void h.view.refresh();
  await answer(h.calls[1], "c");
  assert.deepEqual(ids(h.view), ["c"]);
});

test("Unsaved or edited connections stay in memory even when they carry the old ID", async () => {
  const h = harness();
  const view = h.controller();
  for (const draft of [
    { ...account, apiKey: "sk-new" },
    { ...account, id: undefined },
  ]) {
    void view.open(draft, draft.id ? account : undefined);
    await settle();
    await answer(h.calls.at(-1), "draft-model");
  }
  assert.equal(h.data.size, 0);
  assert.equal(h.calls.length, 2);
});

test("A changed key, URL or account drops late responses from the old connection", async () => {
  for (const change of [{ apiKey: "other" }, { base: "https://other.test/v1" }, { id: "home" }]) {
    const h = harness();
    const view = h.controller();
    const next = { ...account, ...change, revision: "r2" };
    void view.open(account, account);
    await settle();
    void view.open(next, next);
    assert.equal(view.snapshot().models, undefined);
    await settle();
    assert.ok(h.calls[0]!.signal.aborted);
    await answer(h.calls[1], "new");
    await answer(h.calls[0], "old");
    assert.deepEqual(ids(view), ["new"]);
    assert.doesNotMatch([...h.data.values()].join(), /"old"/);
  }
});

test("An older revision finishing late in another picker does not overwrite the newer cache", async () => {
  const h = harness();
  const next = { ...account, revision: "r2", apiKey: "rotated" };
  void h.controller().open(account, account);
  await settle();
  void h.controller().open(next, next);
  await settle();
  await answer(h.calls[1], "new");
  await answer(h.calls[0], "old");
  assert.match(h.data.get("model-cache:work")!, /"r2".*"new"/);
});

test("Two pickers share one request, and one leaving does not abort it", async () => {
  const h = harness();
  const [one, two] = [h.controller(), h.controller()];
  void one.open(account, account);
  void two.open(account, account);
  await settle();
  assert.equal(h.calls.length, 1);
  one.close();
  assert.ok(!h.calls[0]!.signal.aborted);
  await answer(h.calls[0], "shared");
  assert.deepEqual(ids(two), ["shared"]);
  void two.refresh();
  two.close();
  assert.ok(h.calls[1]!.signal.aborted);
});

test("Deleting a service clears its cache and stops in-flight responses from restoring it", async () => {
  const h = await filled();
  await h.store.recordRecent(account, "a");
  void h.view.refresh();
  await h.store.clear("work");
  assert.ok(h.calls[1]!.signal.aborted);
  await answer(h.calls[1], "late");
  await h.store.recordRecent(account, "late");
  assert.equal(h.data.size, 0);
  assert.deepEqual(ids(h.view), ["a", "b"]);
});

test("A corrupt or mismatched cache entry is a miss", async () => {
  for (const raw of ["broken", JSON.stringify({ revision: "r0", fetchedAt: 1_000_000, models: [] })]) {
    const h = harness();
    h.data.set("model-cache:work", raw);
    void h.controller().open(account, account);
    await settle();
    assert.equal(h.calls.length, 1);
  }
});

test("Fingerprints are opaque, stable, and change with every identifying field", async () => {
  const h = await filled();
  const key = h.store.fingerprint(account, account);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(h.view.snapshot()), /secret/);
  assert.equal(h.store.fingerprint({ ...account, base: account.base + "/chat/completions" }, account), key);
  const changes = [
    { apiKey: "other" },
    { base: "https://other.test/v1" },
    { protocol: "responses" as const },
    { id: "home" },
    { revision: "r2" },
  ];
  const keys = changes.map((change) => h.store.fingerprint({ ...account, ...change }, account));
  assert.equal(new Set([key, ...keys]).size, changes.length + 1);
});

test("Accounts with equal connection details stay apart, saved or edited", async () => {
  const other = { ...account, id: "home" };
  for (const edit of [{}, { apiKey: "sk-edited" }]) {
    const h = harness();
    const [one, two] = [h.controller(), h.controller()];
    void one.open({ ...account, ...edit }, account);
    void two.open({ ...other, ...edit }, other);
    await settle();
    assert.equal(h.calls.length, 2);
    await answer(h.calls[0], "one");
    await answer(h.calls[1], "two");
    assert.deepEqual([ids(one), ids(two)], [["one"], ["two"]]);
  }
});

test("The cached status uses the current revision and never sends a request", async (t) => {
  const data = new Map<string, string>();
  const LocalStorage = { getItem: async (key: string) => data.get(key) };
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === "@raycast/api" ? { LocalStorage } : load(request, ...rest);
  let cache: typeof import("../src/model-cache");
  try {
    cache = await import("../src/model-cache");
  } finally {
    loader._load = load;
  }
  const provider = { ...account, model: "embed" };
  const { fetch } = globalThis;
  let requests = 0;
  t.after(() => void (globalThis.fetch = fetch));
  globalThis.fetch = async () => {
    requests++;
    throw new Error("No request expected.");
  };
  const status = (change: Partial<typeof provider> = {}) =>
    cache.cachedModelStatus({ ...provider, ...change });
  assert.equal(await status(), "listed");
  const models = [
    { id: "embed", capability: "unsupported" },
    { id: "gone", lifecycle: "retired" },
  ];
  // An entry far older than the TTL is still the latest known status.
  data.set("model-cache:work", JSON.stringify({ revision: "r1", fetchedAt: 0, models }));
  assert.equal(await status(), "unsupported");
  assert.equal(await status({ model: "gone" }), "retired");
  assert.equal(await status({ model: "absent" }), "unverified");
  assert.equal(await status({ revision: "r2" }), "listed");
  assert.equal(await status({ id: "home" }), "listed");
  assert.equal(requests, 0);
});

test("A27/A29: a timeout keeps the list, and discovery writes nothing but its own cache", async () => {
  const h = await filled();
  h.clock.now += 10;
  void h.view.refresh();
  h.calls[1]!.reject(new DOMException("The operation timed out.", "TimeoutError"));
  await settle();
  assert.deepEqual(ids(h.view), ["a", "b"]);
  assert.ok(h.view.snapshot().error);
  void h.view.refresh();
  await answer(h.calls[2], "c");
  assert.deepEqual([...h.data.keys()], ["model-cache:work"]);
});
