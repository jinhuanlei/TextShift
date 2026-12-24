import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import {
  deleteService,
  deletionImpact,
  fromSettings,
  migratedId,
  saveModelDefault,
  saveService,
  setCommandRef,
  State,
  windowSettings,
} from "../src/accounts";
import type { Completion } from "../src/completion";
import { defaults, ollamaURL, Settings } from "../src/config";
import { Session } from "../src/session";
import { ServiceError } from "../src/service";
import { checkWindow, saveScopes } from "../src/window-state";

const settings: Settings = { ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "a" } };

function harness(initial = settings, source = "text") {
  const sent: { model: string; signal: AbortSignal; finish: (result: string) => void }[] = [];
  const completed: Completion[] = [];
  const session = new Session(
    "translate",
    initial,
    source,
    (provider, _, signal) =>
      new Promise<string>((finish) => sent.push({ model: provider.model, signal, finish })),
    (entry) => completed.push(entry),
  );
  return { session, sent, completed };
}

test("A23: switching the model reruns submitted text, and only the new request completes", async () => {
  const { session, sent, completed } = harness();
  session.start();
  session.changeModel("b");
  assert.equal(sent[0]!.signal.aborted, true);
  assert.deepEqual(
    sent.map((s) => s.model),
    ["a", "b"],
  );
  sent[1]!.finish("new");
  await wait(0);
  sent[0]!.finish("late");
  await wait(0);
  assert.equal(session.snapshot().result, "new");
  assert.deepEqual(
    completed.map((c) => [c.model, c.result, c.serviceName]),
    [["b", "new", "Ollama"]],
  );
});

test("A23: a draft never submits on a model change, a failed request reruns", async () => {
  const draft = harness();
  draft.session.edit("draft");
  draft.session.changeModel("b");
  assert.equal(draft.sent.length, 0);
  assert.equal(draft.session.snapshot().source, "draft");
  assert.equal(draft.session.snapshot().settings.provider.model, "b");

  let calls = 0;
  const failed = new Session("polish", settings, "text", async () => {
    if (++calls === 1) throw new ServiceError("Unavailable");
    return "ok";
  });
  await failed.submit();
  failed.changeModel("b");
  await wait(0);
  assert.equal(calls, 2);
  assert.equal(failed.snapshot().result, "ok");
});

test("A22: a model with a failed test waits for an explicit retry", async () => {
  const { session, sent } = harness();
  session.start();
  session.changeModel("b", "Offline");
  assert.equal(sent.length, 1);
  assert.equal(session.snapshot().error, "Offline");
  void session.submit();
  assert.equal(sent[1]!.model, "b");
  sent[1]!.finish("ok");
  await wait(0);
  assert.equal(session.snapshot().settings.failedTest, undefined);
});

test("A06: a locked window keeps its text and sends nothing", async () => {
  const running = harness();
  running.session.start();
  running.session.lock("Changed");
  assert.equal(running.sent[0]!.signal.aborted, true);
  running.sent[0]!.finish("late");
  running.session.rerun("other");
  running.session.changeModel("b");
  running.session.selectPreset("technical");
  await running.session.submit();
  await wait(0);
  assert.equal(running.sent.length, 1);
  assert.equal(running.completed.length, 0);
  assert.equal(running.session.snapshot().source, "text");
  assert.equal(running.session.snapshot().result, "");

  const early = harness();
  early.session.mount();
  early.session.lock("Changed");
  await wait(0);
  assert.equal(early.sent.length, 0);
});

test("A23: a paused model keeps submitted text eligible, an edited draft stays idle", async () => {
  const submitted = harness();
  submitted.session.start();
  submitted.session.changeModel("b", "Offline");
  submitted.session.changeModel("c");
  assert.deepEqual(
    submitted.sent.map((s) => s.model),
    ["a", "c"],
  );

  const draft = harness();
  draft.session.edit("draft");
  draft.session.changeModel("b", "Offline");
  draft.session.changeModel("c");
  assert.equal(draft.sent.length, 0);
});

const bound = () => {
  const state = fromSettings(settings);
  return { state, current: windowSettings(state, { ...stored(state), model: "a" }) };
};
const stored = (state: State) => state.services[0] as Settings["provider"];
const ready = (state: State) => ({ status: "ready" as const, state });

test("A06: recheck keeps the result, service and model unless the binding changed", async () => {
  const { state, current } = bound();
  const session = new Session("translate", current, "text", async () => "done");
  await session.submit();

  const same = checkWindow(ready(state), session.snapshot().settings);
  assert.equal(same.status, "bound");
  if (same.status === "bound") session.applyPreferences(same.settings);
  assert.equal(session.snapshot().result, "done");

  session.changeModel("b");
  await wait(0);
  const renamed = saveModelDefault(state, "global", current.provider, "c");
  const after = checkWindow(ready(renamed), session.snapshot().settings);
  assert.equal(after.status === "bound" && after.settings.provider.model, "b");

  const moved = saveService(
    state,
    { ...(stored(state) as never as Parameters<typeof saveService>[1]), base: "http://localhost:9/v1" },
    {},
  ).state;
  assert.equal(checkWindow(ready(moved), current).status, "changed");
  const removed = deleteService(state, deletionImpact(state, migratedId, { action: "clear" }));
  assert.equal(checkWindow(ready(removed), current).status, "changed");
  assert.equal(checkWindow({ status: "invalid" }, current).status, "changed");
  assert.equal(checkWindow({ status: "unavailable" }, current).status, "unavailable");
});

test("A23: defaults are offered only for scopes still using the window's service", () => {
  const { state, current } = bound();
  assert.deepEqual(saveScopes(state, current.provider, "polish"), ["polish", "global"]);
  const added = saveService(state, { name: "Other", kind: "Ollama", base: ollamaURL, model: "x" });
  const pinned = setCommandRef(added.state, "polish", { mode: "service", serviceId: added.service.id });
  assert.deepEqual(saveScopes(pinned, current.provider, "polish"), ["global"]);
});
