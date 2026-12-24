import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { defaults, loadSettings, normalizeURL, ollamaURL, Settings } from "../src/config";
import { Session } from "../src/session";
import { captureSelection } from "../src/selection";
import { Generate, ServiceError } from "../src/service";

// These tests follow the source text, so the user prompt is the text alone.
const presets = structuredClone(defaults.presets);
for (const library of Object.values(presets)) for (const preset of library.items) preset.user = "{{text}}";
const provider = { kind: "Ollama" as const, base: ollamaURL, model: "local:1" };
const settings: Settings = { ...defaults, presets, provider };

test("Missing, corrupted and inaccessible settings remain distinct", async () => {
  assert.deepEqual(await loadSettings(async () => undefined), { status: "new" });
  assert.deepEqual(await loadSettings(async () => JSON.stringify(settings)), { status: "ready", settings });
  for (const raw of [
    null,
    "",
    "null",
    "{",
    "{}",
    JSON.stringify({ ...settings, provider: null }),
    JSON.stringify({ ...settings, provider: { ...settings.provider, model: " " } }),
  ]) {
    assert.equal((await loadSettings(async () => raw)).status, "invalid");
  }
  assert.equal(
    (
      await loadSettings(async () => {
        throw Error();
      })
    ).status,
    "unavailable",
  );
});

test("A02: normalize complete endpoints, retain prefixes and reject unsafe addresses", () => {
  assert.equal(normalizeURL("https://localhost/proxy/v1/chat/completions/"), "https://localhost/proxy/v1");
  for (const url of [
    "file:///a",
    "https://user:password@example.org",
    "https://example.org/?token=abc",
    "  ",
  ])
    assert.throws(() => normalizeURL(url));
});

test("A09: never read when disabled, never start from whitespace, failure, timeout or late selection", async () => {
  let reads = 0;
  const app = async () => "/Applications/Editor.app";
  const read = async () => {
    reads++;
    return "text";
  };
  assert.deepEqual(await captureSelection(false, read, read), { text: "", appPath: "" });
  assert.equal(reads, 0);
  assert.equal((await captureSelection(true, async () => "  \n", app)).text, "");
  assert.equal(
    (
      await captureSelection(
        true,
        async () => {
          throw Error();
        },
        app,
      )
    ).text,
    "",
  );
  const { text: source } = await captureSelection(
    true,
    async () => {
      await wait(15);
      return "late";
    },
    app,
    1,
  );
  let count = 0;
  const session = new Session("translate", settings, source, async () => {
    count++;
    return "answer";
  });
  session.start();
  session.edit("draft");
  await wait(30);
  assert.equal(count, 0);
  assert.equal(session.snapshot().source, "draft");
});

for (const command of ["translate", "polish"] as const) {
  test(`A09: ${command} starts once per selection, then waits for explicit submit`, async () => {
    const sent: Parameters<Generate>[1][] = [];
    const session = new Session(command, settings, "字", async (_, messages) => {
      sent.push(messages);
      return "answer";
    });
    session.start();
    session.start();
    await wait(0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.[1]?.content, "字");
    assert.equal(session.snapshot().status, "complete");
    for (const change of ["", "n", "ni", "你", "pasted\ntext", "  "]) session.edit(change);
    await session.submit();
    session.edit("  {{text}}\nfinal  ");
    session.selectPreset("technical");
    await wait(350);
    assert.equal(session.snapshot().result, "");
    assert.equal(sent.length, 1);
    await Promise.all([session.submit(), session.submit()]);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.[1]?.content, "  {{text}}\nfinal  ");
    assert.match(sent[1]![0]!.content, command === "translate" ? /Simplified Chinese/ : /technical clarity/);
  });
}

test("Style changes retain source and provider. Only the current stream can publish.", async () => {
  const calls: Parameters<Generate>[] = [];
  const session = new Session("polish", settings, "original", async (...args) => {
    calls.push(args);
    const id = calls.length;
    await wait(id === 1 ? 35 : 5);
    args[3]("partial " + id);
    return "complete " + id;
  });
  session.start();
  session.selectPreset("technical");
  session.selectPreset("casual");
  assert.equal(calls.length, 3);
  assert.equal(calls[0]?.[2].aborted, true);
  assert.equal(calls[1]?.[2].aborted, true);
  assert.equal(new Set(calls.map((c) => c[1][0]?.content)).size, 3);
  for (const [provider, messages] of calls) {
    assert.deepEqual(provider, settings.provider);
    assert.deepEqual(messages[1], { role: "user", content: "original" });
  }
  await wait(50);
  assert.equal(session.snapshot().result, "complete 3");
  session.selectPreset("general");
  assert.equal(calls[3]?.[1][1]?.content, "original");
  session.edit("next draft");
  await wait(10);
  assert.equal(session.snapshot().result, "");
  assert.equal(session.snapshot().status, "draft");
});

test("Failed tests pause auto-start. Retry sends only the original request and permits recovery.", async () => {
  let count = 0;
  const session = new Session(
    "polish",
    { ...settings, failedTest: "Offline" },
    "text",
    async (_, messages) => {
      assert.equal(messages[1]?.content, "text");
      if (++count === 1) throw new ServiceError("Not available");
      return "ready";
    },
  );
  session.start();
  assert.equal(count, 0);
  assert.equal(session.snapshot().error, "Offline");
  await session.submit();
  assert.equal(session.snapshot().error, "Not available");
  await session.submit();
  assert.equal(count, 2);
  assert.equal(session.snapshot().settings.failedTest, undefined);
});

test("Cancel aborts the transport and discards late errors and fragments", async () => {
  const session = new Session("translate", settings, "source", async (_, __, signal, emit) => {
    emit("part");
    await wait(5);
    assert.ok(signal.aborted);
    emit("late");
    throw Error();
  });
  const done = session.submit();
  assert.equal(session.snapshot().result, "part");
  session.cancel();
  await done;
  assert.equal(session.snapshot().status, "cancelled");
  assert.equal(session.snapshot().result, "");
  assert.equal(session.snapshot().source, "source");
});

test("A09: a replayed workspace mount generates once and exits the waiting state", async () => {
  const sent: string[] = [];
  const session = new Session("polish", settings, "how is you", async (_, messages, signal) => {
    await Promise.resolve();
    signal.throwIfAborted();
    sent.push(messages[1]!.content);
    return "How are you?";
  });

  const cleanup = session.mount();
  cleanup();
  const unmount = session.mount();
  await wait(0);
  assert.deepEqual(sent, ["how is you"]);
  assert.equal(session.snapshot().status, "complete");
  assert.equal(session.snapshot().result, "How are you?");
  unmount();
});

test("A09: closing or editing before startup suppresses the pending submission", async () => {
  let calls = 0;
  for (const action of ["close", "edit"]) {
    const session = new Session("translate", settings, "selected", async () => {
      calls++;
      return "answer";
    });
    const cleanup = session.mount();
    if (action === "close") cleanup();
    else session.edit("draft");
    await wait(0);
    assert.equal(session.snapshot().status, "draft");
    cleanup();
  }
  assert.equal(calls, 0);
});

test("Closing an active workspace releases the running state and ignores late output", async () => {
  let finish!: (value: string) => void;
  const session = new Session(
    "polish",
    settings,
    "selected",
    async () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const cleanup = session.mount();
  await wait(0);
  assert.equal(session.snapshot().status, "running");
  cleanup();
  finish("late response");
  await wait(0);
  assert.equal(session.snapshot().status, "cancelled");
  assert.equal(session.snapshot().result, "");
});
