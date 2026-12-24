import test from "node:test";
import assert from "node:assert/strict";
import { fromSettings, listServices, recordTest, resolve, saveService, setCommandRef } from "../src/accounts";
import { parseBackup, previewBackup, restoreState, serializeBackup } from "../src/backup";
import { defaults, ollamaURL } from "../src/config";

function sample() {
  let state = fromSettings({ ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "local:1" } });
  const claude = { kind: "Claude", base: "https://api.anthropic.com/v1", model: "claude-a" } as const;
  const personal = saveService(state, { ...claude, name: "Personal", apiKey: "sk-test-personal" });
  const work = saveService(personal.state, {
    ...claude,
    name: "Work",
    apiKey: "sk-test-work",
    streaming: false,
  });
  state = setCommandRef(work.state, "polish", {
    mode: "service",
    serviceId: work.service.id,
    model: "team/model-v2:latest",
  });
  return recordTest(state, work.service, { status: "success" });
}

test("A backup keeps keys and references, and restores them under new identities", () => {
  const state = sample();
  const text = serializeBackup(state);
  assert.match(text, /sk-test-personal/);
  assert.doesNotMatch(text, /"revision"|"tests"/);
  const restored = restoreState(parseBackup(text));
  const before = listServices(state).services;
  const after = listServices(restored).services;
  assert.deepEqual(
    after.map((s) => [s.name, s.apiKey, s.streaming]),
    before.map((s) => [s.name, s.apiKey, s.streaming]),
  );
  assert.ok(after.every((s, i) => s.id !== before[i]!.id && s.revision !== before[i]!.revision));
  assert.deepEqual(restored.tests, {});
  assert.deepEqual(restored.presets, state.presets);
  assert.deepEqual(restored.preferences, state.preferences);
  const polish = resolve(restored, "polish");
  assert.ok(polish.status === "ready" && polish.provider.apiKey === "sk-test-work");
  assert.ok(polish.status === "ready" && polish.provider.model === "team/model-v2:latest");

  const edited = restoreState(parseBackup(text.replace('"claude-a"', '"claude-edited"')));
  assert.equal(listServices(edited).services[1]?.model, "claude-edited");
});

test("The preview masks every key", () => {
  const preview = previewBackup(parseBackup(serializeBackup(sample())));
  assert.doesNotMatch(JSON.stringify(preview), /sk-test/);
  assert.equal(
    preview.defaults.polish && "service" in preview.defaults.polish && preview.defaults.polish.service,
    "Work",
  );
});

test("Invalid files are rejected without quoting their content", () => {
  const good = JSON.parse(serializeBackup(sample()));
  const cases: [string, RegExp][] = [
    ['{"apiKey":"sk-test-secret"', /not valid JSON/],
    ["null", /not a TextShift backup/],
    [JSON.stringify({ ...good, version: 2 }), /not supported/],
    [JSON.stringify({ ...good, defaults: { ...good.defaults, global: "gone" } }), /defaults\.global/],
    [
      JSON.stringify({ ...good, services: [{ ...good.services[1], apiKey: undefined }] }),
      /services\.0\.apiKey/,
    ],
    [JSON.stringify({ ...good, preferences: undefined }), /preferences/],
  ];
  for (const [text, message] of cases) {
    assert.throws(
      () => parseBackup(text),
      (error: Error) => message.test(error.message) && !error.message.includes("sk-test"),
    );
  }
});
