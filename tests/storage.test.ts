import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defaults, ollamaURL, Settings } from "../src/config";

let stored: string | undefined;
let gate = Promise.resolve();
let failWrites = false;
const cache = new Map<string, string>();
let cacheRead = async () => {};
let reads = 0;
const supportPath = mkdtempSync(join(tmpdir(), "textshift-storage-"));
after(() => rmSync(supportPath, { recursive: true, force: true }));
const LocalStorage = {
  getItem: async (key: string) => {
    if (key === "textshift.settings") {
      reads++;
      return stored;
    }
    await cacheRead();
    return cache.get(key);
  },
  setItem: async (key: string, value: string) => {
    await gate;
    if (failWrites) throw new Error("disk full");
    if (key === "textshift.settings") stored = value;
  },
  removeItem: async () => {},
  allItems: async () => ({}),
};
// Limit the Raycast stub to the storage import, even if the import fails.
// Two module instances stand for the Translate and Polish runtimes.
let storage: typeof import("../src/storage");
let other: typeof import("../src/storage");
before(async () => {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === "@raycast/api" ? { LocalStorage, environment: { supportPath } } : load(request, ...rest);
  try {
    storage = await import("../src/storage");
    const require = createRequire(__filename);
    delete require.cache[require.resolve("../src/storage")];
    other = require("../src/storage");
    assert.notEqual(other.savePreferences, storage.savePreferences);
  } finally {
    loader._load = load;
  }
});

const settings: Settings = { ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "test:1" } };
const messages = [{ role: "user" as const, content: "Hello" }];

async function open() {
  const result = await storage.readSettings();
  assert.equal(result.status, "ready");
  return (result as { settings: Settings }).settings;
}

test("A settings save from an old snapshot keeps a preset edit that is still being written", async () => {
  const { saveSettings, updateLibrary } = storage;
  stored = JSON.stringify(settings);
  const window = await open();
  let release = () => {};
  gate = new Promise((resolve) => (release = resolve));
  const edit = updateLibrary(window.provider, "polish", (library) => ({
    ...library,
    items: library.items.map((preset) => ({ ...preset, system: "Edited prompt" })),
  }));
  const next = { ...window, provider: { ...window.provider, model: "test:2" } };
  const save = saveSettings(next, window.provider);
  release();
  const [, saved] = await Promise.all([edit, save]);
  assert.equal(saved.provider.model, "test:2");
  assert.equal(saved.presets.polish.items[0]?.system, "Edited prompt");
  assert.deepEqual(await open(), saved);
});

test("Setup and updates never overwrite existing, invalid or newer data", async () => {
  const { saveSettings, updateLibrary } = storage;
  for (const raw of [JSON.stringify(settings), "broken"]) {
    stored = raw;
    await assert.rejects(saveSettings(settings));
    assert.equal(stored, raw);
  }
  stored = undefined;
  await assert.rejects(saveSettings(settings, settings.provider));
  assert.equal(stored, undefined);
  const saved = await saveSettings(settings);
  assert.deepEqual(await open(), saved);
  await assert.rejects(
    updateLibrary({ ...saved.provider, revision: "old" }, "polish", (l) => l),
    /Reopen/,
  );
});

test("A failed write leaves the stored value identical", async () => {
  stored = JSON.stringify(settings);
  failWrites = true;
  await assert.rejects(storage.savePreferences({ autoCopy: false }), /disk full/);
  failWrites = false;
  assert.equal(stored, JSON.stringify(settings));
});

test("Changed defaults keep a window bound; import and deletion stop its requests", async () => {
  const { checkedGeneration, deleteService, exportBackup, importBackup, saveService, setDefaultService } =
    storage;
  stored = JSON.stringify(settings);
  const window = await open();
  const other = await saveService({
    name: "Other",
    kind: "Custom",
    base: "http://other.test/v1",
    model: "m",
  });
  await setDefaultService(other.id);

  const urls: string[] = [];
  let during = async () => {};
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    await during();
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  try {
    const send = () => checkedGeneration(window.provider, messages, new AbortController().signal, () => {});
    assert.equal(await send(), "OK");
    assert.equal(urls[0], ollamaURL + "/chat/completions");

    const backup = await exportBackup();
    during = async () => void (await importBackup(backup));
    await assert.rejects(send(), /Reopen the command/);
    await assert.rejects(send(), /Reopen the command/);
    assert.equal(urls.length, 2);

    const reopened = await open();
    const { loadState, deletionImpact } = await import("../src/accounts");
    const state = await loadState(async () => stored);
    assert.ok(state.status === "ready");
    if (state.status !== "ready") return;
    const impact = deletionImpact(state.state, reopened.provider.id!, { action: "clear" });
    during = async () => void (await deleteService(impact));
    await assert.rejects(
      checkedGeneration(reopened.provider, messages, new AbortController().signal, () => {}),
      /Reopen the command/,
    );
  } finally {
    globalThis.fetch = fetch;
  }
});

test("First-run service setup, and a legacy save never carries a stored key to another host", async () => {
  stored = undefined;
  const added = await storage.saveFirstService(
    { name: "Gateway", kind: "Custom", base: "http://one.test/v1", model: "m", apiKey: "sk-test" },
    defaults,
  );
  const window = await open();
  assert.equal(window.provider.id, added.id);
  const moved = { ...window, provider: { ...window.provider, base: "http://two.test/v1" } };
  await assert.rejects(storage.saveSettings(moved, window.provider), /host changed/);
  const without = { ...moved, provider: { ...moved.provider, apiKey: undefined } };
  const saved = await storage.saveSettings(without, window.provider);
  assert.equal(saved.provider.apiKey, undefined);
});

test("Cached retired or unsupported models send nothing, and a change during the check is seen", async () => {
  stored = undefined;
  const added = await storage.saveFirstService(
    { name: "Cached", kind: "Custom", base: "http://cached.test/v1", model: "old" },
    defaults,
  );
  cache.set(
    "model-cache:" + added.id,
    JSON.stringify({
      revision: added.revision,
      fetchedAt: 0,
      models: [
        { id: "old", lifecycle: "retired" },
        { id: "embed", capability: "unsupported" },
        { id: "aging", lifecycle: "deprecated" },
      ],
    }),
  );
  const window = await open();
  const send = (model: string, signal = new AbortController().signal) =>
    storage.checkedGeneration({ ...window.provider, model }, messages, signal, () => {});
  const urls: string[] = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  try {
    await assert.rejects(send("old"), /retired/);
    await assert.rejects(send("embed"), /does not generate text/);
    assert.deepEqual(urls, []);
    assert.equal(await send("aging"), "OK");
    assert.equal(await send("typed-by-hand"), "OK");
    assert.deepEqual(urls, Array(2).fill("http://cached.test/v1/chat/completions"));

    const controller = new AbortController();
    cacheRead = async () => controller.abort();
    await assert.rejects(send("aging", controller.signal), { name: "AbortError" });
    cacheRead = async () => {
      cacheRead = async () => {};
      await storage.saveService({ ...added, apiKey: "sk-new" });
    };
    await assert.rejects(send("aging"), /Reopen the command/);
    assert.equal(urls.length, 2);
  } finally {
    globalThis.fetch = fetch;
    cacheRead = async () => {};
  }
});

// Holds the first runtime's write open after its read, then starts a write in the second one.
async function overlap(first: () => Promise<unknown>, second: () => Promise<unknown>) {
  let release = () => {};
  gate = new Promise((resolve) => (release = resolve));
  const a = first();
  await sleep(30);
  const b = second();
  await sleep(30);
  release();
  await Promise.all([a, b]);
}

async function twoServices() {
  stored = undefined;
  const first = await storage.saveFirstService(
    { name: "First", kind: "Custom", base: "http://first.test/v1", model: "m", apiKey: "sk-first" },
    defaults,
  );
  const second = await storage.saveService({
    name: "Second",
    kind: "Custom",
    base: "http://second.test/v1",
    model: "m",
  });
  return { first, second };
}

test("Writes from two runtimes keep both changes", async () => {
  await twoServices();
  await overlap(
    () => storage.savePreferences({ autoCopy: false }),
    () => other.savePreferences({ saveHistory: false }),
  );
  const preferences = await storage.readPreferences();
  assert.equal(preferences.autoCopy, false);
  assert.equal(preferences.saveHistory, false);
});

test("A write from the other runtime cannot restore a deleted key", async () => {
  const { first } = await twoServices();
  const { deletionImpact } = await import("../src/accounts");
  const state = await storage.readState();
  assert.ok(state.status === "ready");
  if (state.status !== "ready") return;
  const impact = deletionImpact(state.state, first.id, { action: "clear" });
  await overlap(
    () => storage.deleteService(impact),
    () => other.savePreferences({ autoCopy: false }),
  );
  assert.ok(!stored?.includes("sk-first"));
  assert.equal((await storage.readPreferences()).autoCopy, false);
});

test("A failed write releases the lock for the other runtime", async () => {
  await twoServices();
  failWrites = true;
  await assert.rejects(storage.savePreferences({ autoCopy: false }), /disk full/);
  failWrites = false;
  await other.savePreferences({ saveHistory: false });
  assert.equal((await storage.readPreferences()).saveHistory, false);
});

test("A change in the other runtime aborts a running request, and rechecks stop afterwards", async () => {
  const { first } = await twoServices();
  const window = await open();
  const fetch = globalThis.fetch;
  let calls = 0;
  let started = () => {};
  let reply: (() => Response) | undefined;
  globalThis.fetch = async (_url, init) => {
    calls++;
    started();
    if (reply) return reply();
    return new Promise<Response>((_resolve, reject) =>
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)),
    );
  };
  const send = () =>
    storage.checkedGeneration(window.provider, messages, AbortSignal.timeout(5000), () => {});
  const idle = async () => {
    const before = reads;
    await sleep(700);
    assert.equal(reads, before);
  };
  try {
    reply = () =>
      new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
    assert.equal(await send(), "OK");
    await idle();

    reply = undefined;
    const running = new Promise<void>((resolve) => (started = resolve));
    const rejected = assert.rejects(send(), /Reopen the command/);
    await running;
    await other.saveService({ ...first, apiKey: "sk-new" });
    await rejected;
    assert.equal(calls, 2);
    await idle();
  } finally {
    globalThis.fetch = fetch;
  }
});

test("A18/A25: a failed delete or import write keeps the old configuration, and a retry works", async () => {
  const { first } = await twoServices();
  const { deletionImpact } = await import("../src/accounts");
  const saved = await storage.readState();
  assert.ok(saved.status === "ready");
  if (saved.status !== "ready") return;
  const impact = deletionImpact(saved.state, first.id, { action: "clear" });
  const backup = await storage.exportBackup();
  const before = stored;
  failWrites = true;
  await assert.rejects(storage.deleteService(impact), /disk full/);
  await assert.rejects(storage.importBackup(backup), /disk full/);
  failWrites = false;
  assert.equal(stored, before);
  // A fresh read, as after a restart, still sees both services, and the same preview applies.
  await storage.deleteService(impact);
  assert.ok(!stored?.includes("sk-first"));
});

test("A24: an edited backup restores into an empty store with keys, keyless services and preferences", async () => {
  await twoServices();
  await storage.savePreferences({ historyLimit: 7 });
  const backup = JSON.parse(await storage.exportBackup());
  backup.services[0].model = "edited-model";
  stored = undefined;
  await storage.importBackup(JSON.stringify(backup));
  const restored = await storage.readState();
  assert.ok(restored.status === "ready");
  if (restored.status !== "ready") return;
  const { listServices } = await import("../src/accounts");
  const services = listServices(restored.state).services;
  assert.deepEqual(
    services.map((s) => [s.model, s.apiKey]),
    backup.services.map((s: { model: string; apiKey?: string }) => [s.model, s.apiKey]),
  );
  assert.equal((await storage.readPreferences()).historyLimit, 7);
  assert.ok(!JSON.stringify(backup).includes("history."));
});

test("presets can be saved without a command window", async () => {
  stored = JSON.stringify(settings);

  const state = await storage.savePresets("polish", (library) => ({ ...library, selected: "concise" }));

  assert.equal(state.presets.polish.selected, "concise");
  assert.equal(JSON.parse(stored!).presets.polish.selected, "concise");
});
