import test from "node:test";
import assert from "node:assert/strict";
import {
  Connection,
  discoveryBlock,
  matchesModel,
  modelStatus,
  parseModelID,
  sameConnection,
  selectableModel,
  visibleModels,
} from "../src/model-list";
import type { ModelInfo } from "../src/service";

const models: ModelInfo[] = [
  { id: "old", lifecycle: "deprecated", capability: "text" },
  { id: "embed", capability: "unsupported" },
  { id: "gone", lifecycle: "retired" },
  { id: "mystery" },
  { id: "team/model:v1", name: "Friendly Name", capability: "text" },
  { id: "used", capability: "unknown" },
  { id: "main" },
];

test("Defaults and recent successes lead, and unusable models are left out", () => {
  const ids = visibleModels(models, { defaultModel: "main", recent: ["used", "absent"] }).map((m) => m.id);
  assert.deepEqual(ids, ["main", "used", "team/model:v1", "mystery", "old"]);
});

test("The selected ID stays visible with its status", () => {
  const status = (selected: string) =>
    visibleModels(models, { selected }).find((model) => model.id === selected)?.status;
  assert.equal(status("gone"), "retired");
  assert.equal(status("embed"), "unsupported");
  assert.equal(status("old"), "deprecated");
  assert.equal(status("mystery"), "listed");
  assert.equal(status("custom/id:2"), "unverified");
  // Without any loaded list, a saved ID is not reported missing.
  assert.equal(modelStatus("custom/id:2", undefined), "listed");
  assert.equal(modelStatus("custom/id:2", []), "unverified");
});

test("Only known retired and unsupported models are not selectable", () => {
  for (const id of ["gone", "embed"]) assert.ok(!selectableModel(id, models));
  for (const id of ["old", "mystery", "used", "main", "custom/id:2"]) assert.ok(selectableModel(id, models));
  assert.ok(selectableModel("gone", undefined));
});

test("Search matches names and full IDs, and manual IDs keep their punctuation", () => {
  const model = { id: "team/model:v1", name: "Friendly Name" };
  for (const query of ["friendly", "MODEL:v1", "team/", ""]) assert.ok(matchesModel(model, query));
  assert.ok(!matchesModel(model, "other"));
  assert.equal(parseModelID("  team/model:v1 "), "team/model:v1");
  assert.equal(parseModelID("two words"), undefined);
  assert.equal(parseModelID("  "), undefined);
});

test("Discovery waits for a valid URL and a required key", () => {
  assert.ok(discoveryBlock({ kind: "Custom", base: "nope" }));
  assert.ok(discoveryBlock({ kind: "Custom", base: "https://api.test/v1?q=1" }));
  assert.ok(discoveryBlock({ kind: "Claude", base: "https://api.test/v1" }));
  assert.equal(discoveryBlock({ kind: "Ollama", base: "http://localhost:11434/v1" }), undefined);
});

test("A key is only sent to the host it was entered or confirmed for", () => {
  const saved: Connection = { kind: "Custom", base: "https://one.test/v1", apiKey: "secret" };
  const moved = { ...saved, base: "https://two.test/v1" };
  assert.equal(discoveryBlock({ ...saved, base: "https://one.test/v2" }, saved), undefined);
  assert.match(discoveryBlock(moved, saved)!, /Confirm/);
  assert.match(discoveryBlock({ ...moved, apiKey: "secret " }, saved)!, /Confirm/);
  assert.match(discoveryBlock({ ...moved, apiKey: "new" }, saved)!, /Confirm/);
  // An unsaved draft gets the same protection.
  assert.match(discoveryBlock(saved)!, /Confirm/);
  assert.equal(discoveryBlock(saved, undefined, saved.base), undefined);
  assert.match(discoveryBlock(moved, undefined, saved.base)!, /Confirm/);
  assert.equal(discoveryBlock(moved, saved, moved.base), undefined);
});

test("Equivalent spellings are one connection, and a protocol or key change is not", () => {
  const saved: Connection = { kind: "OpenAI", base: "https://api.test/v1", apiKey: "secret" };
  assert.ok(
    sameConnection(saved, { ...saved, base: "https://api.test/v1/responses/", protocol: "responses" }),
  );
  assert.ok(!sameConnection(saved, { ...saved, protocol: "chat" }));
  assert.ok(!sameConnection(saved, { ...saved, apiKey: "other" }));
});
