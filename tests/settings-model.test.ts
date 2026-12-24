import test from "node:test";
import assert from "node:assert/strict";
import {
  deleteService,
  deletionImpact,
  fromSettings,
  resolve,
  saveService,
  setCommandRef,
  setGlobalService,
  State,
  updatePreferences,
  windowSettings,
} from "../src/accounts";
import { defaults, ollamaURL, Settings } from "../src/config";
import { formTest, impactLines, serviceInput, testResult, windowOutcome } from "../src/settings-model";

const settings: Settings = { ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "one:1" } };

function two() {
  const first = fromSettings(settings);
  const { state, service } = saveService(first, {
    name: "Other",
    kind: "Ollama",
    base: ollamaURL,
    model: "two:1",
  });
  const resolved = resolve(state);
  assert.equal(resolved.status, "ready");
  const bound = resolved.status === "ready" ? resolved.service : service;
  return { state, bound, other: service };
}

const open = (state: State, model = "temp:1") => {
  const resolved = resolve(state);
  assert.equal(resolved.status, "ready");
  if (resolved.status !== "ready") throw new Error();
  return windowSettings(state, { ...resolved.provider, model });
};

test("A window keeps its service and model when defaults and preferences change", () => {
  const { state, bound, other } = two();
  const window = open(state);
  assert.deepEqual(windowOutcome(state, window), { status: "unchanged" });
  let next = setGlobalService(state, other.id);
  assert.deepEqual(windowOutcome(next, window), { status: "unchanged" });
  next = updatePreferences(next, { primary: "French" });
  const outcome = windowOutcome(next, window);
  assert.equal(outcome.status, "changed");
  if (outcome.status !== "changed") return;
  assert.equal(outcome.settings.provider.id, bound.id);
  assert.equal(outcome.settings.provider.model, "temp:1");
  assert.equal(outcome.settings.primary, "French");
});

test("Editing or deleting the bound connection loses the window", () => {
  const { state, bound } = two();
  const window = open(state);
  const edited = saveService(state, { ...serviceInput(bound, bound), base: "http://127.0.0.1:1/v1" }).state;
  assert.equal(windowOutcome(edited, window).status, "lost");
  const removed = deleteService(state, deletionImpact(state, bound.id, { action: "clear" }));
  assert.equal(windowOutcome(removed, window).status, "lost");
});

test("The impact preview names direct, inherited, window and running effects", () => {
  const { state, bound, other } = two();
  const assigned = setCommandRef(state, "polish", { mode: "service", serviceId: bound.id });
  const window = open(assigned);
  const impact = deletionImpact(assigned, bound.id, {
    action: "replace",
    serviceId: other.id,
    model: "new:1",
  });
  const text = impactLines(assigned, impact, {
    command: "translate",
    settings: window,
    wasRunning: true,
  }).join("\n");
  assert.match(text, /Translate \(inherited\): Ollama · one:1 → Other · new:1/);
  assert.match(text, /Polish \(assigned\)/);
  assert.match(text, /default model of Other to new:1/);
  assert.match(text, /model choice \(temp:1\) is discarded/);
  assert.match(text, /running in this window has been stopped/);
  // A model pinned for the command is not a temporary window choice.
  const pinned = setCommandRef(state, "polish", { mode: "service", serviceId: bound.id, model: "pin:1" });
  const cleared = deletionImpact(pinned, bound.id, { action: "clear" });
  const info = { command: "polish" as const, settings: open(pinned, "pin:1") };
  assert.doesNotMatch(impactLines(pinned, cleared, info).join("\n"), /model choice/);
  // A change after the preview must require a new one.
  assert.throws(() => deleteService(setGlobalService(assigned, other.id), impact), /Review the deletion/);
});

test("A service added after deleting the last one does not silently take over commands", () => {
  const state = fromSettings(settings);
  const empty = deleteService(state, deletionImpact(state, "default", { action: "clear" }));
  const added = saveService(empty, { name: "New", kind: "Ollama", base: ollamaURL, model: "n:1" }).state;
  assert.equal(resolve(added).status, "ready");
  assert.equal(resolve(added, "translate").status, "needs-setup");
});

test("Test results map between the form and storage", () => {
  const failed = { status: "failed", message: "No access." } as const;
  assert.equal(testResult({ status: "untested" }), undefined);
  assert.deepEqual(testResult(failed), { status: "failed", error: "No access." });
  const { state, bound } = two();
  const saved = saveService(state, serviceInput(bound, bound), { test: testResult(failed) }).state;
  assert.deepEqual(formTest(saved, bound.id, "one:1"), failed);
  assert.deepEqual(formTest(saved, bound.id, "other"), { status: "untested" });
  // A form opened before another edit cannot overwrite it.
  const moved = saveService(saved, { ...serviceInput(bound, bound), base: "http://127.0.0.1:1/v1" }).state;
  assert.throws(() => saveService(moved, serviceInput(bound, bound)), /changed or was deleted/);
});
