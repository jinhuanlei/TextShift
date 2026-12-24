import test from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { defaults, ollamaURL, Settings } from "../src/config";

const items = new Map<string, string>();
const LocalStorage = {
  getItem: async (key: string) => items.get(key),
  setItem: async (key: string, value: string) => void items.set(key, value),
  removeItem: async (key: string) => void items.delete(key),
  allItems: async () => Object.fromEntries(items),
};

test("A22: success records the recent model and clears its failed test before settling", async () => {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === "@raycast/api"
      ? { LocalStorage, Clipboard: { copy: async () => {} }, showToast: async () => {}, Toast: { Style: {} } }
      : load(request, ...rest);
  try {
    const { effects, onCompletion } = await import("../src/effects");
    const storage = await import("../src/storage");
    const initial: Settings = {
      ...defaults,
      autoCopy: false,
      saveHistory: false,
      provider: { kind: "Ollama", base: ollamaURL, model: "a" },
      failedTest: "Offline",
    };
    const saved = await storage.saveSettings(initial);
    assert.equal(saved.failedTest, "Offline");
    onCompletion({} as never, saved, () => true);
    await effects.settled();
    const opened = await storage.openCommand("polish");
    assert.equal(opened.status === "ready" && opened.settings.failedTest, undefined);
    assert.ok([...items.values()].some((value) => value.includes('"ids":["a"]')));
  } finally {
    loader._load = load;
  }
});
