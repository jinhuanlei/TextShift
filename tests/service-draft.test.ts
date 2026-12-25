import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProvider,
  choosePreset,
  confirmKey,
  connectionBlock,
  createCapabilityCheck,
  createTestRunner,
  duplicateName,
  editKey,
  endpointPreview,
  freeName,
  initialDraft,
  nameError,
  needsKeyConfirmation,
  withUnsupported,
} from "../src/service-draft";
import type { Provider } from "../src/provider";
import type { Capability, ModelInfo } from "../src/service";

const stored: Provider = {
  id: "service-1",
  revision: "revision-1",
  name: "Work",
  kind: "Custom",
  base: "https://a.example/v1",
  protocol: "chat",
  apiKey: "fake-key",
  model: "team/model:v1",
  streaming: false,
};

test("Editing keeps identity and settings", () => {
  const { provider } = buildProvider(initialDraft(stored), stored);
  assert.deepEqual(provider, stored);
});

test("A new service starts as unauthenticated Ollama with streaming on", () => {
  const { provider } = buildProvider({ ...initialDraft(), model: "local:latest" });
  assert.equal(provider?.apiKey, undefined);
  assert.equal(provider?.streaming, true);
  assert.equal(provider?.id, undefined);
  assert.equal(initialDraft().name, "");
  assert.equal(freeName("Ollama", ["ollama"]), "Ollama 2");
});

test("A key is never used on another host without confirmation", () => {
  let draft = initialDraft(stored);
  assert.equal(needsKeyConfirmation({ ...draft, base: "https://a.example/other" }), false);
  draft = { ...draft, base: "https://b.example/v1" };
  assert.equal(buildProvider(draft, stored).provider, undefined);
  draft = confirmKey(draft);
  assert.equal(connectionBlock(draft), undefined);
  assert.equal(needsKeyConfirmation({ ...draft, base: "https://c.example/v1" }), true);

  // An unsaved key is bound too, including one typed before the address.
  const unsaved = editKey({ ...initialDraft(), useKey: true, base: "" }, "fake-key");
  assert.equal(needsKeyConfirmation({ ...unsaved, base: "https://b.example" }), true);
});

test("Changing the provider drops the key and model", () => {
  const draft = choosePreset(initialDraft(stored), "OpenAI");
  assert.deepEqual([draft.apiKey, draft.model, draft.protocol, draft.name], ["", "", "responses", "Work"]);
  assert.ok(connectionBlock(draft));
});

test("Authentication holds requests until a key exists, and None omits the key", () => {
  const custom = { ...initialDraft(), kind: "Custom" as const, useKey: true, model: "m" };
  assert.ok(connectionBlock(custom));
  const open = buildProvider({ ...initialDraft(stored), useKey: false }, stored);
  assert.equal(open.provider?.apiKey, undefined);
});

test("Model IDs with spaces and unsafe addresses are rejected", () => {
  const draft = initialDraft(stored);
  assert.ok(buildProvider({ ...draft, model: "two words" }).error);
  assert.ok(buildProvider({ ...draft, base: "https://a.example/v1?key=1" }).error);
});

test("Duplicate names block saving, except the service's own", () => {
  assert.equal(duplicateName(" work ", ["Work"], stored), false);
  assert.equal(duplicateName("home", ["Work", "Home"], stored), true);
  assert.equal(nameError({ ...initialDraft(stored), name: " " }, []), undefined);
});

test("The preview does not repeat a pasted operation path", () => {
  const draft = { ...initialDraft(stored), base: "https://a.example/v1/chat/completions" };
  assert.equal(endpointPreview(draft), "https://a.example/v1/chat/completions");
});

test("Cancelled tests are aborted and their late results dropped", async () => {
  const pending: { signal: AbortSignal; finish: () => void }[] = [];
  const runner = createTestRunner(
    (_, signal) => new Promise<void>((finish) => pending.push({ signal, finish })),
  );
  const describe = () => "failed";
  const first = runner.start(stored, describe);
  assert.equal(await runner.start(stored, describe), undefined);
  runner.cancel();
  const second = runner.start(stored, describe);
  pending[0]!.finish();
  pending[1]!.finish();
  assert.equal(await first, undefined);
  assert.equal(pending[0]!.signal.aborted, true);
  assert.deepEqual(await second, { status: "success" });

  const failing = createTestRunner(async () => {
    throw new Error("offline");
  });
  assert.deepEqual(await failing.start(stored, describe), { status: "failed", message: "failed" });
});

test("Editing part of a key does not approve it for a new host", () => {
  const moved = { ...initialDraft(stored), base: "https://b.example/v1" };
  assert.ok(connectionBlock(editKey(moved, "fake-ke")));
  assert.equal(needsKeyConfirmation(editKey(editKey(moved, ""), "other-key")), false);
  assert.equal(needsKeyConfirmation(editKey(initialDraft(stored), "fake-ke")), false);
});

test("Known retired and non-text models are blocked, missing and unknown ones are not", () => {
  const draft = initialDraft(stored);
  const build = (models?: ModelInfo[], model = draft.model) =>
    buildProvider({ ...draft, model }, stored, models);
  assert.match(build([{ id: draft.model, lifecycle: "retired" }]).error!, /Retired/);
  assert.match(build([{ id: draft.model, capability: "unsupported" }], ` ${draft.model} `).error!, /text/);
  assert.match(build(withUnsupported(undefined, draft.model, true)).error!, /text/);
  for (const models of [
    undefined,
    [],
    [{ id: draft.model, capability: "unknown" as const, lifecycle: "deprecated" as const }],
  ])
    assert.ok(build(models).provider);
});

test("A capability check is shared per selection, aborted on change, and retried when unknown", async () => {
  const calls: { signal: AbortSignal; finish: (value: Capability) => void }[] = [];
  const checker = createCapabilityCheck(
    (_, signal) => new Promise((finish) => calls.push({ signal, finish })),
  );
  const provider: Provider = { kind: "Ollama", base: "http://localhost:11434/v1", model: "a" };
  const first = checker.check(provider);
  assert.equal(checker.check({ ...provider }), first);
  checker.check({ ...provider, model: "b" });
  assert.equal(calls[0]!.signal.aborted, true);
  checker.check({ ...provider, model: "b", apiKey: "other" });
  assert.equal(calls[1]!.signal.aborted, true);
  calls[2]!.finish("unknown");
  await checker.check({ ...provider, model: "b", apiKey: "other" });
  checker.check({ ...provider, model: "b", apiKey: "other" });
  assert.equal(calls.length, 4);
});

test("A saved default name is dropped with its provider, a typed name stays", () => {
  const saved = { ...stored, name: "Ollama 2" };
  assert.equal(choosePreset(initialDraft(saved), "Gemini").name, "");
  assert.equal(choosePreset(initialDraft(stored), "Gemini").name, "Work");
});
