import test, { before } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { defaults, ollamaURL, Settings } from "../src/config";

let stored: string | undefined;
let gate = Promise.resolve();
const LocalStorage = {
  getItem: async () => stored,
  setItem: async (_key: string, value: string) => {
    await gate;
    stored = value;
  },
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
const next: Settings = { ...settings, provider: { ...settings.provider, model: "test:2" } };

test("A settings save from an old snapshot keeps a preset edit that is still being written", async () => {
  const { saveSettings, updateLibrary } = storage;
  stored = JSON.stringify(settings);
  let release = () => {};
  gate = new Promise((resolve) => (release = resolve));
  const edit = updateLibrary(settings.provider, "polish", (library) => ({
    ...library,
    items: library.items.map((preset) => ({ ...preset, system: "Edited prompt" })),
  }));
  const save = saveSettings(next, settings.provider);
  release();
  const [, saved] = await Promise.all([edit, save]);
  assert.equal(saved.provider.model, "test:2");
  assert.equal(saved.presets.polish.items[0]?.system, "Edited prompt");
  assert.deepEqual(JSON.parse(stored!), saved);
});

test("An update leaves changed or invalid storage untouched, while first-run setup writes", async () => {
  const { saveSettings } = storage;
  for (const raw of [JSON.stringify(next), "broken", undefined]) {
    stored = raw;
    await assert.rejects(saveSettings(settings, settings.provider), /settings changed or could not be read/);
    assert.equal(stored, raw);
  }
  for (const raw of ["broken", undefined]) {
    stored = raw;
    await saveSettings(settings);
    assert.deepEqual(JSON.parse(stored!), settings);
  }
});
