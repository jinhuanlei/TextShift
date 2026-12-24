import test, { before } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { defaults, ollamaURL, Settings } from "../src/config";

let stored: string | undefined;
let gate = Promise.resolve();
let failWrites = false;
const cache = new Map<string, string>();
let cacheRead = async () => {};
const LocalStorage = {
  getItem: async (key: string) => {
    if (key === "textshift.settings") return stored;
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
let storage: typeof import("../src/storage");
before(async () => {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === "@raycast/api" ? { LocalStorage } : load(request, ...rest);
  try {
    storage = await import("../src/storage");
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
