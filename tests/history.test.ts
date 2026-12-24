import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { defaults, loadSettings, ollamaURL, settingsSchema } from "../src/config";

const store = new Map<string, string>();
const secret = "SECRET stored text";
let failRead = false;
let failWrite = false;
let failRemove = "";
const tick = () => new Promise((resolve) => setImmediate(resolve));
const LocalStorage = {
  allItems: async () => {
    await tick();
    if (failRead) throw new Error(secret);
    return Object.fromEntries(store);
  },
  setItem: async (key: string, value: string) => {
    await tick();
    if (failWrite) throw new Error(secret);
    store.set(key, value);
  },
  removeItem: async (key: string) => {
    await tick();
    if (failRemove && store.get(key)?.includes(failRemove)) throw new Error(secret);
    store.delete(key);
  },
};
type History = typeof import("../src/history");
// Two module instances stand in for the Translate and Polish runtimes.
let history: History;
let other: History;
before(async () => {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === "@raycast/api" ? { LocalStorage } : load(request, ...rest);
  try {
    history = await import("../src/history");
    delete require.cache[require.resolve("../src/history")];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    other = require("../src/history") as History;
  } finally {
    loader._load = load;
  }
  assert.notEqual(history.appendHistory, other.appendHistory);
});
beforeEach(() => {
  store.clear();
  store.set("textshift.settings", "untouched");
  store.set("textshift.historyLimit", "untouched");
  failRead = false;
  failWrite = false;
  failRemove = "";
});

const prefix = "textshift.history.";
const historyKeys = () => [...store.keys()].filter((key) => key.startsWith(prefix));
const unrelated = () => [store.get("textshift.settings"), store.get("textshift.historyLimit")];
const safe = (message: RegExp) => (error: Error) => {
  assert.match(error.message, message);
  assert.doesNotMatch(error.message + String(error.cause), /SECRET/);
  return true;
};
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

test("Overlapping appends from two runtimes keep every entry", async () => {
  await Promise.all([history.appendHistory(entry("a"), 5), other.appendHistory(entry("b"), 5)]);
  assert.deepEqual((await sources()).sort(), ["a", "b"]);
});

test("Overlapping appends at the limit keep exactly the newest entries", async () => {
  await history.appendHistory(entry("old"), 2);
  await Promise.all([
    history.appendHistory(entry("a"), 2),
    other.appendHistory(entry("b"), 2),
    history.appendHistory(entry("c"), 2),
  ]);
  assert.equal(historyKeys().length, 2);
  const list = await history.listHistory();
  assert.deepEqual(await other.listHistory(), list);
  // Runtimes stamp independently, so "b" can tie with "a" or "c".
  assert.ok(list.some((item) => item.source === "c"));
  assert.ok(!list.some((item) => item.source === "old"));
});

test("A deletion is not revived by an overlapping append", async () => {
  await history.appendHistory(entry("gone"), 5);
  const [gone] = await history.listHistory();
  await Promise.all([other.appendHistory(entry("new"), 5), history.deleteHistory(gone!.id)]);
  assert.deepEqual(await sources(), ["new"]);
});

test("Only whitelisted fields are stored", async () => {
  await history.appendHistory({ ...entry("a"), apiKey: "secret", base: ollamaURL } as never, 5);
  assert.doesNotMatch(store.get(historyKeys()[0]!)!, /secret|apiKey|localhost/);
  await assert.rejects(
    history.appendHistory({ ...entry("a"), source: 1 } as never, 5),
    safe(/Could not save/),
  );
});

test("A failed write is reported safely and does not block the next one", async () => {
  failWrite = true;
  await assert.rejects(history.appendHistory(entry("lost"), 5), safe(/Could not save/));
  failWrite = false;
  await history.appendHistory(entry("kept"), 5);
  assert.deepEqual(await sources(), ["kept"]);
});

test("A read failure deletes nothing and can be retried", async () => {
  await history.appendHistory(entry("a"), 5);
  failRead = true;
  await assert.rejects(history.listHistory(), safe(/Could not read/));
  await assert.rejects(history.trimHistory(1), safe(/Could not read/));
  await assert.rejects(history.clearHistory(), safe(/Could not read/));
  // The entry is written even though the following trim cannot read.
  await history.appendHistory(entry("b"), 1);
  assert.equal(historyKeys().length, 2);
  failRead = false;
  await history.trimHistory(1);
  assert.deepEqual(await sources(), ["b"]);
});

test("A partial removal failure is reported after trying the other entries", async () => {
  for (const source of ["stuck", "a", "b"]) await history.appendHistory(entry(source), 5);
  failRemove = "stuck";
  await assert.rejects(history.trimHistory(1), safe(/Could not trim/));
  assert.deepEqual(await sources(), ["b", "stuck"]);
  await assert.rejects(history.clearHistory(), safe(/Could not clear/));
  assert.deepEqual(await sources(), ["stuck"]);
  const [stuck] = await history.listHistory();
  await assert.rejects(history.deleteHistory(stuck!.id), safe(/Could not delete/));
  failRemove = "";
  await history.clearHistory();
  assert.deepEqual(historyKeys(), []);
  assert.deepEqual(unrelated(), ["untouched", "untouched"]);
});

test("Damaged records are skipped and left alone until cleared", async () => {
  store.set(prefix + "broken", "SECRET{");
  store.set(prefix + "half", JSON.stringify({ id: "half" }));
  await assert.rejects(history.listHistory(), safe(/damaged/));
  await history.appendHistory(entry("good"), 1);
  await history.appendHistory(entry("newer"), 1);
  assert.deepEqual(await sources(), ["newer"]);
  // A valid record under a different key could not be deleted by its id, so it is skipped.
  const copy = store.get(historyKeys().find((key) => store.get(key)!.includes("newer"))!)!;
  store.set(prefix + "copy", copy);
  assert.deepEqual(await sources(), ["newer"]);
  assert.equal(store.get(prefix + "broken"), "SECRET{");
  await history.clearHistory();
  assert.deepEqual(historyKeys(), []);
  assert.deepEqual(unrelated(), ["untouched", "untouched"]);
});
