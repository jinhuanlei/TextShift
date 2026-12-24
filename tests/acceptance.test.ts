import test from "node:test";
import assert from "node:assert/strict";
import {
  deleteService,
  deletionImpact,
  findService,
  loadState,
  resolve,
  saveService,
  ServiceInput,
  setCommandRef,
  setGlobalService,
  State,
  updatePresets,
  windowSettings,
} from "../src/accounts";
import { defaults, ollamaURL, Settings } from "../src/config";
import { activePreset } from "../src/presets";
import { buildProvider, initialDraft } from "../src/service-draft";
import { Session } from "../src/session";

const settings: Settings = { ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "local:1" } };
const load = async (raw: unknown) => {
  const result = await loadState(async () => raw);
  assert.equal(result.status, "ready");
  return (result as { state: State }).state;
};
const account = (name: string): ServiceInput => ({
  name,
  kind: "Claude",
  base: `https://${name}.test/v1`,
  apiKey: "sk-test-" + name,
  model: "model-" + name,
});

test("A02: a new Ollama draft has the local address and saves without a key", () => {
  const draft = initialDraft();
  assert.equal(draft.base, ollamaURL);
  assert.equal(draft.useKey, false);
  const built = buildProvider({ ...draft, model: "local:1" });
  assert.equal(built.provider?.apiKey, undefined);
});

test("A03: switching or deleting one account leaves the other's address, model and key intact", async () => {
  const work = saveService(await load(JSON.stringify(settings)), account("work"));
  const both = saveService(work.state, account("home"));
  const home = findService(both.state, both.service.id);
  const switched = setGlobalService(setGlobalService(both.state, work.service.id), both.service.id);
  assert.deepEqual(findService(switched, work.service.id), findService(both.state, work.service.id));
  const impact = deletionImpact(switched, work.service.id, { action: "clear" });
  assert.deepEqual(findService(deleteService(switched, impact), both.service.id), home);
});

test("A11: editing the source aborts the running request at once", () => {
  let signal: AbortSignal | undefined;
  const session = new Session("polish", settings, "source", (_, __, abort) => {
    signal = abort;
    return new Promise<string>(() => {});
  });
  void session.submit();
  assert.equal(signal?.aborted, false);
  session.edit("changed");
  assert.equal(signal?.aborted, true);
});

test("A14: each command keeps its own preset across a reload, and a deleted one stays on General", async () => {
  const select = (state: State, command: "translate" | "polish", id: string) =>
    updatePresets(state, command, (library) => ({ ...library, selected: id }));
  let state = select(await load(JSON.stringify(settings)), "polish", "technical");
  state = select(state, "translate", "academic");
  const active = async (saved: State, command: "translate" | "polish") => {
    const reloaded = await load(JSON.stringify(saved));
    const resolved = resolve(reloaded, command);
    assert.ok(resolved.status === "ready");
    return activePreset(windowSettings(reloaded, resolved.provider).presets[command]).id;
  };
  assert.equal(await active(state, "polish"), "technical");
  assert.equal(await active(state, "translate"), "academic");
  state = updatePresets(state, "polish", (library) => ({
    selected: "general",
    items: library.items.filter((item) => item.id !== "technical"),
  }));
  assert.equal(await active(state, "polish"), "general");
  assert.equal(await active(state, "translate"), "academic");
});

test("A19: a damaged record can be repaired, then used without a key and with a typed model", async () => {
  const state = await load(JSON.stringify(settings));
  const broken = { id: "broken", name: "Broken", kind: "Custom", model: null };
  const stored = setCommandRef({ ...state, services: [...state.services, broken] }, "polish", {
    mode: "inherit",
  });
  const repaired = saveService(stored, {
    id: "broken",
    name: "Repaired",
    kind: "Custom",
    base: "http://repaired.test/v1",
    model: "team/model-v2:latest",
  }).state;
  const assigned = setCommandRef(repaired, "polish", { mode: "service", serviceId: "broken" });
  const resolved = resolve(assigned, "polish");
  assert.ok(resolved.status === "ready");
  assert.equal(resolved.provider.model, "team/model-v2:latest");
  assert.equal(resolved.provider.apiKey, undefined);
});
