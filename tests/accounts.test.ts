import test from "node:test";
import assert from "node:assert/strict";
import {
  boundService,
  deleteService,
  deletionImpact,
  findService,
  listServices,
  loadState,
  modelScopes,
  recordTest,
  resolve,
  saveModelDefault,
  saveService,
  Service,
  ServiceInput,
  setCommandRef,
  State,
  windowSettings,
} from "../src/accounts";
import { defaults, ollamaURL } from "../src/config";

const v2 = JSON.stringify({
  ...defaults,
  failedTest: "Model not found.",
  provider: { kind: "Ollama", base: ollamaURL, model: "local:1" },
});
const load = async (raw: unknown) => {
  const result = await loadState(async () => raw);
  assert.equal(result.status, "ready");
  return (result as { state: State }).state;
};
const claude: ServiceInput = {
  name: "Work Claude",
  kind: "Claude",
  base: "https://api.anthropic.com/v1",
  apiKey: "sk-test-work",
  model: "claude-a",
};
const edit = (service: Service, change: Partial<ServiceInput>): ServiceInput => ({ ...service, ...change });

test("Migration keeps a stable identity and the failed test across reads", async () => {
  const [first, second] = [await load(v2), await load(v2)];
  assert.deepEqual(first, second);
  const resolved = resolve(first, "polish");
  assert.equal(resolved.status, "ready");
  if (resolved.status !== "ready") return;
  assert.equal(windowSettings(first, resolved.provider).failedTest, "Model not found.");
  assert.ok(boundService(second, resolved.provider));
  // A version 3 value round-trips unchanged.
  assert.deepEqual(await load(JSON.stringify(first)), first);
});

test("Read failures and bad data are distinct from a first run", async () => {
  assert.deepEqual(await loadState(async () => undefined), { status: "new" });
  for (const raw of [null, "", "{", "null", '{"version":3}', '{"version":9}']) {
    assert.equal((await loadState(async () => raw)).status, "invalid");
  }
  const failed = await loadState(async () => {
    throw new Error("locked");
  });
  assert.equal(failed.status, "unavailable");
});

test("Commands inherit or override, and only connection changes unbind a window", async () => {
  const added = saveService(await load(v2), claude);
  let state = setCommandRef(added.state, "polish", { mode: "service", serviceId: added.service.id });
  const polish = resolve(state, "polish");
  const translate = resolve(state, "translate");
  assert.ok(polish.status === "ready" && translate.status === "ready");
  if (polish.status !== "ready" || translate.status !== "ready") return;
  assert.equal(polish.provider.model, "claude-a");
  assert.equal(translate.provider.kind, "Ollama");

  const renamed = saveService(state, edit(added.service, { model: "claude-b", name: "Claude 2" }));
  assert.ok(boundService(renamed.state, polish.provider));
  for (const change of [{ apiKey: "sk-test-other" }, { protocol: "chat" as const }]) {
    assert.equal(
      boundService(saveService(state, edit(added.service, change)).state, polish.provider),
      undefined,
    );
  }
  const moved = edit(added.service, { base: "https://example.test/v1" });
  assert.throws(() => saveService(state, moved), /host changed/);
  state = saveService(state, moved, { confirmKeyForNewHost: true }).state;
  assert.equal(boundService(state, polish.provider), undefined);
  assert.throws(() => saveService(state, edit(added.service, {})), /changed or was deleted/);
});

test("Test results belong to a model and drop when the connection or response mode changes", async () => {
  const added = saveService(await load(v2), claude);
  const tested = added.service;
  const failed = recordTest(added.state, tested, { status: "failed", error: "Bad key sk-test-work" });
  assert.equal(failed.tests[tested.id]?.["claude-a"]?.error, "Bad key ***");
  assert.equal(failed.tests[tested.id]?.["claude-b"], undefined);
  const plain = saveService(failed, edit(tested, { streaming: false })).state;
  assert.deepEqual(plain.tests[tested.id], {});
  // A late result from the old response mode is ignored.
  assert.deepEqual(recordTest(plain, tested, { status: "success" }).tests[tested.id], {});
});

test("A model default is saved only in scopes that still use the window's service", async () => {
  const added = saveService(await load(v2), claude);
  const state = setCommandRef(added.state, "polish", { mode: "service", serviceId: added.service.id });
  assert.deepEqual(modelScopes(state, added.service), ["polish"]);
  assert.throws(() => saveModelDefault(state, "global", added.service, "claude-b"), /another service/);
  const next = saveModelDefault(state, "polish", added.service, "claude-b");
  assert.deepEqual(next.commands.polish, { mode: "service", serviceId: added.service.id, model: "claude-b" });
  assert.equal(findService(next, added.service.id)?.model, "claude-a");
});

test("Deletion previews impact, then replaces or clears without fallback", async () => {
  const added = saveService(await load(v2), claude);
  const state = setCommandRef(added.state, "polish", { mode: "service", serviceId: "default" });

  const replace = deletionImpact(state, "default", { action: "replace", serviceId: added.service.id });
  assert.deepEqual(
    replace.scopes.map((s) => [s.scope, s.via, s.after?.model]),
    [
      ["global", "direct", "claude-a"],
      ["translate", "inherited", "claude-a"],
      ["polish", "direct", "claude-a"],
    ],
  );
  const replaced = deleteService(state, replace);
  assert.equal(replaced.global, added.service.id);
  assert.deepEqual(replaced.commands.translate, { mode: "inherit" });

  const clear = deletionImpact(state, "default", { action: "clear" });
  const cleared = deleteService(state, clear);
  assert.equal(cleared.global, null);
  assert.deepEqual(cleared.commands, { translate: { mode: "setup" }, polish: { mode: "setup" } });
  assert.equal(resolve(cleared, "translate").status, "needs-setup");
  assert.equal(listServices(cleared).services.length, 1);

  const changed = setCommandRef(state, "polish", { mode: "inherit" });
  assert.throws(() => deleteService(changed, clear), /changed since the preview/);
});

test("A damaged record blocks only its own references and survives other writes", async () => {
  const state = await load(v2);
  const broken = { id: "broken", name: "Broken", kind: "Claude", model: null };
  const stored: State = { ...state, services: [...state.services, broken] };
  const direct: State = {
    ...stored,
    commands: { ...stored.commands, polish: { mode: "service", serviceId: "broken" } },
  };
  assert.deepEqual(resolve(direct, "polish"), {
    status: "needs-setup",
    reason: "damaged",
    serviceId: "broken",
  });
  assert.equal(resolve(direct, "translate").status, "ready");
  assert.deepEqual(saveService(direct, claude).state.services[1], broken);
  assert.throws(() => saveService(state, { ...claude, apiKey: undefined }), /API key/);
});

test("A window binds to connection fields, not only to an id and revision", async () => {
  const added = saveService(await load(v2), claude);
  const window = added.service;
  const withRecord = (change: Partial<Service>): State => ({
    ...added.state,
    services: added.state.services.map((record, index) => (index ? { ...window, ...change } : record)),
  });
  for (const change of [
    { apiKey: "sk-test-other" },
    { base: "https://example.test/v1" },
    { protocol: "chat" as const },
    { kind: "Custom" as const },
  ]) {
    assert.equal(boundService(withRecord(change), window), undefined);
  }
  assert.ok(boundService(withRecord({ name: "Renamed", model: "claude-b", streaming: false }), window));
  // Two different legacy values share the migrated id and revision.
  const other = await load(
    JSON.stringify({ ...defaults, provider: { kind: "Custom", base: "http://other.test/v1", model: "m" } }),
  );
  assert.equal(boundService(other, findService(await load(v2), "default")!), undefined);
});

test("Duplicate service ids are refused instead of selecting the first", async () => {
  const added = saveService(await load(v2), claude);
  const id = added.service.id;
  const state: State = {
    ...added.state,
    services: [...added.state.services, { ...added.service, apiKey: "sk-test-copy" }],
  };
  assert.equal(findService(state, id), undefined);
  assert.equal(boundService(state, added.service), undefined);
  assert.equal(listServices(state).damaged.length, 2);
  assert.equal(resolve({ ...state, global: id }).status, "needs-setup");
  assert.throws(() => saveService(state, edit(added.service, {})), /share this ID/);
  assert.throws(() => setCommandRef(state, "polish", { mode: "service", serviceId: id }), /valid/);
  assert.throws(() => deletionImpact(state, "default", { action: "replace", serviceId: id }), /valid/);
});

test("A deletion preview covers replacement changes and commands pinned to its default model", async () => {
  const added = saveService(await load(v2), claude);
  const id = added.service.id;
  const state = setCommandRef(added.state, "polish", { mode: "service", serviceId: id });
  const impact = deletionImpact(state, "default", { action: "replace", serviceId: id, model: "claude-b" });
  assert.deepEqual(
    impact.scopes.map((s) => [s.scope, s.before?.model, s.after?.model]),
    [
      ["global", "local:1", "claude-b"],
      ["translate", "local:1", "claude-b"],
      ["polish", "claude-a", "claude-b"],
    ],
  );
  assert.ok(!JSON.stringify(impact).includes("sk-test"));
  const rekeyed = saveService(state, edit(added.service, { apiKey: "sk-test-other" })).state;
  const sameRevision = {
    ...state,
    services: state.services.map((record, index) =>
      index ? { ...added.service, apiKey: "sk-test-other" } : record,
    ),
  };
  for (const changed of [rekeyed, sameRevision]) {
    assert.throws(() => deleteService(changed, impact), /changed since the preview/);
  }
});
