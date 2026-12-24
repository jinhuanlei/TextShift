import assert from "node:assert/strict";
import test from "node:test";
import { defaults, ollamaURL } from "../src/config";
import { canReplace, captureSelection, replaceSelection } from "../src/selection";
import { automatic } from "../src/prompts";
import { Snapshot } from "../src/session";

const original = { text: " selected\ntext ", appPath: "/Applications/Editor.app" };
const complete: Snapshot = {
  status: "complete",
  languages: automatic,
  source: original.text,
  result: "Revised *text*\nwith formatting.",
  settings: { ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "local" } },
};
const unexpected = async (): Promise<never> => assert.fail("Unexpected side effect");

test("A13: only complete results from a captured selection can replace text", async () => {
  assert.ok(canReplace(original, complete));
  for (const status of ["draft", "running", "error", "cancelled"] as const) {
    assert.equal(canReplace(original, { ...complete, status }), false);
  }
  assert.equal(canReplace(original, { ...complete, result: " " }), false);
  assert.equal(canReplace(original, { ...complete, source: "Manual edit" }), false);
  assert.equal(canReplace({ text: "", appPath: "" }, complete), false);
  const unverified = await captureSelection(true, unexpected, async () => {
    throw Error();
  });
  assert.equal(unverified.text, "");
  assert.equal(canReplace(unverified, complete), false);
  assert.equal(await replaceSelection(unverified, complete, unexpected, () => true, unexpected), "stale");
});

test("A13: a matching app and selection receive exactly the unescaped result", async () => {
  const writes: string[] = [];
  const outcome = await replaceSelection(
    original,
    complete,
    async () => ({ ...original }),
    () => true,
    async (text) => {
      writes.push(text);
    },
  );
  assert.equal(outcome, "pasted");
  assert.deepEqual(writes, [complete.result]);
});

test("A13: changed, missing or unreadable selections and different apps cannot receive a paste", async () => {
  for (const current of [
    { ...original, text: original.text.trim() },
    { ...original, text: "" },
    { ...original, appPath: "/Applications/Other.app" },
    { ...original, appPath: "" },
    await captureSelection(
      true,
      async () => new Promise<string>(() => {}),
      async () => original.appPath,
      2,
    ),
  ]) {
    assert.equal(
      await replaceSelection(
        original,
        complete,
        async () => current,
        () => true,
        unexpected,
      ),
      "changed",
    );
  }
});

test("A13: editing, regeneration or closing during validation prevents a late paste", async () => {
  let active = true;
  const outcome = await replaceSelection(
    original,
    complete,
    async () => {
      active = false;
      return original;
    },
    () => active,
    unexpected,
  );
  assert.equal(outcome, "stale");
});

test("A13: paste failures propagate without consuming the result", async () => {
  await assert.rejects(
    replaceSelection(
      original,
      complete,
      async () => original,
      () => true,
      async () => {
        throw Error("Paste failed");
      },
    ),
    /Paste failed/,
  );
  assert.equal(canReplace(original, complete), true);
});

test("A09: read only the identified app and preserve the exact selection", async () => {
  const targets: string[] = [];
  const selection = await captureSelection(
    true,
    async (path) => {
      targets.push(path);
      return original.text;
    },
    async () => original.appPath,
  );
  assert.deepEqual(selection, original);
  assert.deepEqual(targets, [original.appPath]);
});

test("A09: no selection leaves the input empty without another read", async () => {
  for (const value of ["", "  \n", null]) {
    let calls = 0;
    const selection = await captureSelection(
      true,
      async () => {
        calls++;
        if (value === null) throw Error("Accessibility unavailable");
        return value;
      },
      async () => original.appPath,
    );
    assert.equal(selection.text, "");
    assert.equal(calls, 1);
  }
});
