import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { defaults, loadSettings, ollamaURL, settingsSchema } from "../src/config";

const store = new Map<string, string>();
let failWrite = false;
const LocalStorage = {
  getItem: async (key: string) => store.get(key),
  setItem: async (key: string, value: string) => {
    await new Promise((resolve) => setImmediate(resolve));
    if (failWrite) throw new Error("disk");
    store.set(key, value);
  },
  removeItem: async (key: string) => store.delete(key),
};
let history: typeof import("../src/history");
before(async () => {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === "@raycast/api" ? { LocalStorage } : load(request, ...rest);
  try {
    history = await import("../src/history");
  } finally {
    loader._load = load;
  }
});
beforeEach(() => {
  store.clear();
  store.set("textshift.settings", "untouched");
  failWrite = false;
});

const key = "textshift.history";
const entry = (source: string) => ({
  command: "translate" as const,
  source,
  result: " result\n",
  presetName: "General",
  serviceName: "Ollama",
  model: "test:1",
  primary: "Simplified Chinese",
  secondary: "English",
  sourceLanguage: "auto",
  targetLanguage: "auto",
});
const sources = async () => (await history.listHistory()).map((item) => item.source);

test("Old settings gain the new defaults and keep preferences and presets", async () => {
  const { autoCopy, saveHistory, historyLimit, ...base } = defaults;
  const presets = structuredClone(base.presets);
  presets.translate.items[0]!.system = "Mine";
  const old = {
    ...base,
    presets,
    autoLoad: false,
    primary: "French",
    provider: { kind: "Ollama", base: ollamaURL, model: "test:1" },
  };
  const added = { autoCopy, saveHistory, historyLimit };
  assert.deepEqual(added, { autoCopy: true, saveHistory: true, historyLimit: 100 });
  assert.deepEqual(await loadSettings(async () => JSON.stringify(old)), {
    status: "ready",
    settings: { ...old, ...added },
  });
  const v1 = { ...old, version: 1, presets: undefined, polishStyle: "Casual" };
  const loaded = await loadSettings(async () => JSON.stringify(v1));
  assert.ok(loaded.status === "ready");
  assert.partialDeepStrictEqual(loaded.settings, { ...added, primary: "French", autoLoad: false });

  const custom = { ...old, autoCopy: false, saveHistory: false, historyLimit: 3 };
  assert.deepEqual(settingsSchema.parse(custom), custom);
  for (const bad of [{ historyLimit: 0 }, { historyLimit: 1.5 }, { saveHistory: "no" }])
    assert.equal(settingsSchema.safeParse({ ...old, ...bad }).success, false);
});

test("Concurrent appends keep every entry, newest first, within the limit", async () => {
  await Promise.all(["a", "b", "c"].map((source) => history.appendHistory(entry(source), 2)));
  const entries = await history.listHistory();
  assert.deepEqual(await sources(), ["c", "b"]);
  assert.equal(entries[0]!.result, " result\n");
  assert.notEqual(entries[0]!.id, entries[1]!.id);
  await history.trimHistory(1);
  assert.deepEqual(await sources(), ["c"]);
  for (const limit of [0, -1, 1.5, NaN]) {
    await assert.rejects(history.trimHistory(limit), /positive integer/);
    await assert.rejects(history.appendHistory(entry("x"), limit), /positive integer/);
  }
  assert.deepEqual(await sources(), ["c"]);
});

test("Only whitelisted fields are stored", async () => {
  await history.appendHistory({ ...entry("a"), apiKey: "secret", base: ollamaURL } as never, 5);
  assert.doesNotMatch(store.get(key)!, /secret|apiKey|localhost/);
});

test("A failed write is reported and does not block the next one", async () => {
  failWrite = true;
  await assert.rejects(history.appendHistory(entry("lost"), 5), /disk/);
  failWrite = false;
  await history.appendHistory(entry("kept"), 5);
  assert.deepEqual(await sources(), ["kept"]);
});

test("Damaged data is left alone until cleared, and bad records are skipped", async () => {
  for (const raw of ["broken", "{}"]) {
    store.set(key, raw);
    await assert.rejects(history.listHistory(), /damaged/);
    await assert.rejects(history.appendHistory(entry("a"), 5), /damaged/);
    await assert.rejects(history.deleteHistory("a"), /damaged/);
    assert.equal(store.get(key), raw);
    await history.clearHistory();
    assert.equal(store.has(key), false);
  }
  await history.appendHistory(entry("good"), 5);
  store.set(key, JSON.stringify([null, { id: "half" }, ...JSON.parse(store.get(key)!)]));
  const [good] = await history.listHistory();
  assert.equal(good!.source, "good");
  await history.deleteHistory(good!.id);
  assert.deepEqual(await history.listHistory(), []);
  assert.equal(store.get("textshift.settings"), "untouched");
});
