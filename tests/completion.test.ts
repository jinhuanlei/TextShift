import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { Completion, createEffects, EffectSettings } from "../src/completion";
import { defaults, ollamaURL, Settings } from "../src/config";
import { canReplace } from "../src/selection";
import { Session } from "../src/session";
import { Generate } from "../src/service";

// These tests follow the source text, so the user prompt is the text alone.
const presets = structuredClone(defaults.presets);
for (const library of Object.values(presets)) for (const preset of library.items) preset.user = "{{text}}";
const provider = { kind: "Ollama" as const, base: ollamaURL, model: "local:1" };
const settings: Settings = { ...defaults, presets, provider };
const on = { autoCopy: true, saveHistory: true, historyLimit: 7 };

function harness(generate: Generate, toggles: EffectSettings = on) {
  const copies: string[] = [];
  const saved: [Completion, number][] = [];
  const effects = createEffects({
    read: async () => toggles,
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
  await run.effects.settled();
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
    const effects = createEffects({ read: async () => on, copy: io("copy"), append: io("append") });
    let report: ReturnType<typeof effects.complete> | undefined;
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
    assert.deepEqual(await report, {
      settingsFailed: false,
      copyFailed: broken === "copy",
      historyFailed: broken === "append",
    });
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
    read: async () => on,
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
  const busy = createEffects({ read: async () => on, copy: () => blocker, append: async () => {} });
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
  await run.effects.settled();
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

// Effects whose settings are read through `read`, as if another command could change them.
function shared(read: () => Promise<EffectSettings>) {
  const copies: string[] = [];
  const saved: number[] = [];
  const effects = createEffects({
    read,
    copy: async (text) => void copies.push(text),
    append: async (_, limit) => void saved.push(limit),
  });
  return { effects, copies, saved };
}

const entry = { result: "answer" } as Completion;
const off = { autoCopy: false, saveHistory: false, historyLimit: 7 };
const current = () => true;

test("Toggles disabled elsewhere stop effects, and a disabled run is never opted back in", async () => {
  for (const [submitted, now] of [
    [on, off],
    [off, on],
  ] as const) {
    const run = shared(async () => now);
    await run.effects.complete(entry, submitted, current);
    assert.deepEqual([run.copies, run.saved], [[], []]);
  }
  for (const autoCopy of [true, false]) {
    const run = shared(async () => ({ ...on, autoCopy, saveHistory: !autoCopy }));
    await run.effects.complete(entry, on, current);
    assert.deepEqual([run.copies.length, run.saved.length], [Number(autoCopy), Number(!autoCopy)]);
  }
});

test("The latest history limit applies, and settled covers the settings read", async () => {
  const run = shared(async () => {
    await wait(10);
    return { ...on, historyLimit: 2 };
  });
  void run.effects.complete(entry, on, current);
  await run.effects.settled();
  assert.deepEqual([run.copies, run.saved], [["answer"], [2]]);
});

test("Unreadable settings skip automatic effects but keep manual copy", async () => {
  const run = shared(async () => {
    throw new Error();
  });
  assert.deepEqual(await run.effects.complete(entry, on, current), {
    settingsFailed: true,
    copyFailed: false,
    historyFailed: false,
  });
  assert.deepEqual([run.copies, run.saved], [[], []]);
  assert.equal(await run.effects.copy("answer"), true);
});

test("One failed settings read skips both effects, even if a later read would succeed", async () => {
  let reads = 0;
  const run = shared(async () => {
    if (++reads === 1) throw new Error();
    return on;
  });
  const report = await run.effects.complete(entry, on, current);
  assert.equal(report.settingsFailed, true);
  assert.equal(reads, 1);
  assert.deepEqual([run.copies, run.saved], [[], []]);
});

test("A result that goes stale or unmounts during the settings read is not written", async () => {
  for (const action of ["edit", "close"]) {
    let reads = 0;
    const run = shared(async () => {
      reads++;
      await wait(10);
      return on;
    });
    const session = new Session(
      "polish",
      settings,
      "source",
      async () => "answer",
      (result, submitted, isCurrent) => void run.effects.complete(result, submitted, isCurrent),
    );
    const close = session.mount();
    await wait(1);
    assert.equal(session.snapshot().status, "complete");
    assert.ok(reads > 0);
    if (action === "edit") session.edit("draft");
    else close();
    await run.effects.settled();
    assert.deepEqual([run.copies, run.saved], [[], []], action);
  }
});

test("A fixed-language preset does not record a stale language override", async () => {
  const run = harness(async () => "answer");
  run.session.changeLanguage("target", { code: "ja", name: "Japanese" });
  const library = run.session.library;
  run.session.applyLibrary({
    ...library,
    items: library.items.map((item) =>
      item.id === "general" ? { ...item, system: "Translate into French." } : item,
    ),
  });
  assert.equal(run.session.snapshot().languages.target.name, "Japanese");
  await run.session.submit();
  await run.effects.settled();
  assert.equal(run.saved[0]?.[0].sourceLanguage, "Set by preset");
  assert.equal(run.saved[0]?.[0].targetLanguage, "Set by preset");
});
