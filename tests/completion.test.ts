import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { Completion, createEffects, EffectSettings } from "../src/completion";
import { defaults, ollamaURL, Settings } from "../src/config";
import { canReplace } from "../src/selection";
import { Session } from "../src/session";
import { Generate } from "../src/service";

const settings: Settings = { ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "local:1" } };
const on = { autoCopy: true, saveHistory: true, historyLimit: 7 };

function harness(generate: Generate, toggles: EffectSettings = on) {
  const copies: string[] = [];
  const saved: [Completion, number][] = [];
  const effects = createEffects({
    copy: async (text) => void copies.push(text),
    append: async (entry, limit) => void saved.push([entry, limit]),
  });
  const session = new Session("translate", settings, "source", generate, (entry, _, isCurrent) => {
    void effects.complete(entry, toggles, isCurrent);
  });
  return { session, effects, copies, saved };
}

test("A11: only the latest of three runs copies and saves, once, even when the first returns last", async () => {
  let calls = 0;
  const run = harness(async () => {
    const id = ++calls;
    await wait(id === 1 ? 30 : 5);
    return "result " + id;
  });
  run.session.start();
  run.session.selectPreset("technical");
  run.session.selectPreset("natural");
  await wait(50);
  assert.deepEqual(run.copies, ["result 3"]);
  assert.equal(run.saved.length, 1);
  assert.deepEqual(run.saved[0], [
    {
      command: "translate",
      source: "source",
      result: "result 3",
      presetName: "Natural",
      serviceName: "Ollama",
      model: "local:1",
      primary: "Simplified Chinese",
      secondary: "English",
      sourceLanguage: "auto",
      targetLanguage: "auto",
    },
    7,
  ]);
});

test("A13: each toggle controls only its own effect", async () => {
  for (const autoCopy of [true, false])
    for (const saveHistory of [true, false]) {
      const run = harness(async () => "answer", { autoCopy, saveHistory, historyLimit: 1 });
      await run.session.submit();
      await run.effects.settled();
      assert.equal(run.copies.length, Number(autoCopy));
      assert.equal(run.saved.length, Number(saveHistory));
    }
});

test("A11: drafts, cancel, close, edit and partial failures cause no effects", async () => {
  for (const action of ["cancel", "close", "edit", "error"]) {
    const run = harness(async (_, __, ___, emit) => {
      emit("partial");
      await wait(5);
      if (action === "error") throw new Error("interrupted");
      return "late";
    });
    const close = run.session.mount();
    await wait(0);
    if (action === "cancel") run.session.cancel();
    if (action === "close") close();
    if (action === "edit") run.session.edit("draft");
    await wait(15);
    assert.deepEqual([run.copies, run.saved], [[], []], action);
  }
  const draft = harness(async () => "unused");
  draft.session.edit("draft");
  await wait(0);
  assert.deepEqual([draft.copies, draft.saved], [[], []]);
});

test("Metadata is captured at submission", async () => {
  const run = harness(async () => {
    await wait(5);
    return "answer";
  });
  const done = run.session.submit();
  const library = run.session.library;
  run.session.applyLibrary({
    ...library,
    items: library.items.map((item) => (item.id === "general" ? { ...item, name: "Renamed" } : item)),
  });
  await done;
  assert.equal(run.saved[0]?.[0].presetName, "General");
});

test("One failing effect does not disrupt the other, and a copy retry only copies", async () => {
  for (const broken of ["copy", "append"]) {
    let generations = 0;
    let fail = true;
    const done: string[] = [];
    const io = (name: string) => () => {
      // Throw synchronously to cover more than rejected promises.
      if (name === broken && fail) throw new Error();
      done.push(name);
      return Promise.resolve();
    };
    const effects = createEffects({ copy: io("copy"), append: io("append") });
    let report: Promise<{ copyFailed: boolean; historyFailed: boolean }> | undefined;
    const session = new Session(
      "polish",
      settings,
      "source",
      async () => `answer ${++generations}`,
      (entry, _, isCurrent) => {
        report = effects.complete(entry, on, isCurrent);
      },
    );
    await session.submit();
    assert.deepEqual(await report, { copyFailed: broken === "copy", historyFailed: broken === "append" });
    assert.deepEqual(done, [broken === "copy" ? "append" : "copy"]);
    assert.equal(session.snapshot().result, "answer 1");
    fail = false;
    assert.equal(await effects.copy("answer 1"), true);
    assert.equal(generations, 1);
  }
});

test("A slow older clipboard write cannot overwrite a newer one, and stale queued copies are dropped", async () => {
  const written: string[] = [];
  const effects = createEffects({
    copy: async (text) => {
      await wait(text === "first" ? 20 : 1);
      written.push(text);
    },
    append: async () => {},
  });
  const first = effects.copy("first");
  const stale = effects.copy("stale", () => false);
  const last = effects.copy("last");
  assert.deepEqual(await Promise.all([first, stale, last]), [true, false, true]);
  assert.deepEqual(written, ["first", "last"]);
});

test("An edit after completion drops a copy that has not started", async () => {
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => (release = resolve));
  const busy = createEffects({ copy: () => blocker, append: async () => {} });
  void busy.copy("earlier");
  let queued: Promise<unknown> | undefined;
  let copied = true;
  const session = new Session(
    "polish",
    settings,
    "source",
    async () => "answer",
    (_, __, isCurrent) => {
      queued = busy.copy("answer", isCurrent).then((value) => (copied = value));
    },
  );
  await session.submit();
  session.edit("draft");
  release();
  await queued;
  assert.equal(copied, false);
});

test("Rerun sends an identical or replacement source once and never replaces an unrelated selection", async () => {
  const sent: string[] = [];
  const run = harness(async (_, messages) => {
    sent.push(messages[1]!.content);
    await wait(5);
    return "answer";
  });
  await run.session.submit();
  run.session.rerun("source");
  await wait(10);
  run.session.rerun("older");
  run.session.rerun("from history");
  await wait(20);
  assert.deepEqual(sent, ["source", "source", "older", "from history"]);
  assert.deepEqual(run.copies, ["answer", "answer", "answer"]);
  assert.deepEqual(
    run.saved.map(([entry]) => entry.source),
    ["source", "source", "from history"],
  );
  const selection = { text: "source", appPath: "/Applications/Editor.app" };
  assert.equal(canReplace(selection, run.session.snapshot()), false);
});

test("A throwing completion callback leaves the result complete", async () => {
  const session = new Session(
    "polish",
    settings,
    "source",
    async () => "answer",
    () => {
      throw new Error();
    },
  );
  await session.submit();
  assert.equal(session.snapshot().status, "complete");
  assert.equal(session.snapshot().result, "answer");
});

test("A result discarded by new preferences is no longer current", async () => {
  let current!: () => boolean;
  const session = new Session(
    "translate",
    settings,
    "source",
    async () => "answer",
    (_, __, isCurrent) => {
      current = isCurrent;
    },
  );
  await session.submit();
  session.applyPreferences({ ...session.snapshot().settings, autoCopy: false });
  assert.equal(current(), true);
  session.applyPreferences({ ...session.snapshot().settings, primary: "Japanese" });
  assert.equal(current(), false);
});
