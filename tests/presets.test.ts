import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { defaults, loadSettings, ollamaURL, Settings, settingsSchema } from "../src/config";
import {
  activePreset,
  builtins,
  defaultLibrary,
  librarySchema,
  nameError,
  newPreset,
  removePreset,
  savePreset,
  templateError,
} from "../src/presets";
import { auto, automatic, directionLabel, languages, messages, usesLanguage } from "../src/prompts";
import { generate, Generate } from "../src/service";
import { Session } from "../src/session";

const settings: Settings = { ...defaults, provider: { kind: "Ollama", base: ollamaURL, model: "test:1" } };
const source = languages.find((lang) => lang.code === "en")!;
const target = languages.find((lang) => lang.code === "zh-Hans")!;

test("Upgrade each M1 style without losing the provider, languages or a failed test", async () => {
  for (const polishStyle of ["General", "Technical", "Casual"]) {
    const old = {
      version: 1,
      provider: settings.provider,
      autoLoad: false,
      primary: "French",
      secondary: "Italian",
      failedTest: "Offline",
      polishStyle,
    };
    const loaded = await loadSettings(async () => JSON.stringify(old));
    assert.equal(loaded.status, "ready");
    const next = loaded.settings;
    assert.equal(next.version, 2);
    assert.equal(activePreset(next.presets.polish).name, polishStyle);
    assert.equal(next.presets.translate.selected, "general");
    assert.deepEqual(next.provider, old.provider);
    assert.deepEqual(
      [next.autoLoad, next.primary, next.secondary, next.failedTest],
      [false, "French", "Italian", "Offline"],
    );
    assert.deepEqual(await loadSettings(async () => JSON.stringify(next)), loaded);
  }
});

test("Each command starts with six editable presets and rejects corrupt libraries", () => {
  for (const command of ["translate", "polish"] as const) {
    const library = defaultLibrary(command);
    assert.equal(library.items.length, 6);
    assert.ok(librarySchema.safeParse(library).success);
    for (const preset of library.items) {
      assert.match(preset.user, /^<text>\n\{\{text\}\}\n<\/text>\n/);
      assert.ok(preset.system.length);
      if (command === "translate") {
        assert.ok(usesLanguage(preset, "target"));
        assert.ok(usesLanguage(preset, "source"));
      }
    }
    assert.throws(() => removePreset(library, "general"));
    for (const invalid of [
      { ...library, selected: "invalid" },
      { selected: "technical", items: library.items.slice(1) },
      { ...library, items: library.items.concat(library.items) },
      { ...library, items: [{ ...activePreset(library), user: "No placeholder" }] },
    ])
      assert.equal(librarySchema.safeParse(invalid).success, false);
  }
});

test("A08: reject missing text, malformed and unknown variables with their positions", () => {
  assert.match(templateError("Please translate.", true)!, /{{text}}/);
  assert.match(templateError("{{text}}\n  {{typo}}", true)!, /{{typo}} at line 2, column 3/);
  assert.match(templateError("{{targetLanguage")!, /line 1, column 1/);
  assert.match(templateError("{{constructor}}")!, /constructor/);
  assert.equal(templateError("{{text}}\n{{sourceLanguage}}", true), undefined);
  const library = defaultLibrary("polish");
  assert.throws(() => savePreset(library, { ...activePreset(library), system: "{{missing}}" }));
  assert.ok(nameError(library, { ...newPreset(), name: "  gEnERal " }));
});

test("A20: independent copies, single-pass substitution and exact system and user roles", () => {
  const original = activePreset(settings.presets.translate);
  const copy = newPreset(original);
  assert.notEqual(copy.id, original.id);
  copy.system = "{{sourceLanguage}} ({{sourceLanguageCode}}) to {{targetLanguage}} ({{targetLanguageCode}})";
  copy.user = "From {{primaryLanguage}} to {{secondaryLanguage}}\n{{text}}";
  const text = "  {{text}} $& $$ $1 {{targetLanguage}}\n```js\nparseURL()\n```  ";
  const updated = savePreset(settings.presets.translate, copy);
  assert.deepEqual(activePreset(updated), original);
  assert.deepEqual(original, builtins.translate[0]);
  assert.deepEqual(messages("translate", settings, text, { source, target }, copy), [
    { role: "system", content: "English (en) to Simplified Chinese (zh-Hans)" },
    { role: "user", content: "From Simplified Chinese to English\n" + text },
  ]);
  assert.equal(
    messages("translate", settings, text, automatic, copy)[0].content,
    "auto (auto) to auto (auto)",
  );
  assert.equal(
    messages("polish", settings, text, { source, target }, copy)[0].content,
    "auto (auto) to same (same)",
  );
});

test("A14: editing or deleting the active preset cancels work without resending the source", async () => {
  const calls: Parameters<Generate>[] = [];
  const session = new Session("polish", settings, "original", async (...args) => {
    calls.push(args);
    await wait(10);
    args[3]("late");
    return "done";
  });
  session.start();
  const edited = { ...activePreset(session.library), system: "Make it concise." };
  session.applyLibrary(savePreset(session.library, edited));
  assert.ok(calls[0]![2].aborted);
  assert.equal(calls.length, 1);
  session.applyLibrary(savePreset(session.library, builtins.polish[0]!));
  assert.deepEqual(activePreset(session.library), builtins.polish[0]);
  session.selectPreset("technical");
  const run = session.submit();
  session.applyLibrary(removePreset(session.library, "technical"));
  assert.ok(calls[1]![2].aborted);
  await run;
  assert.equal(calls.length, 2);
  assert.equal(session.snapshot().source, "original");
  assert.equal(session.snapshot().status, "draft");
  assert.equal(session.snapshot().result, "");
  const reopened = await loadSettings(async () => JSON.stringify(session.snapshot().settings));
  assert.equal(reopened.status, "ready");
  assert.equal(reopened.settings.presets.polish.selected, "general");
  assert.equal(
    reopened.settings.presets.polish.items.some((p) => p.id === "technical"),
    false,
  );
  assert.deepEqual(reopened.settings.presets.translate, settings.presets.translate);
});

test("A save that finishes after a newer selection keeps that selection and its result", async () => {
  const calls: Parameters<Generate>[] = [];
  const session = new Session("polish", settings, "original", async (...args) => {
    calls.push(args);
    await wait(10);
    return args[1][0]!.content;
  });
  const edit = (system: string) =>
    savePreset(session.library, { ...session.library.items.find((p) => p.id === "general")!, system });

  // The save lands after the newer preset has completed.
  let saved = edit("First edit.");
  session.selectPreset("technical");
  await session.submit();
  const done = session.snapshot().result;
  session.applyLibrary(saved);
  assert.equal(session.library.selected, "technical");
  assert.equal(session.snapshot().status, "complete");
  assert.equal(session.snapshot().result, done);
  assert.equal(session.library.items[0]!.system, "First edit.");

  // The save lands while the newer preset is still running.
  session.selectPreset("general");
  await wait(20);
  saved = edit("Second edit.");
  session.selectPreset("casual");
  session.applyLibrary(saved);
  assert.equal(calls.at(-1)![2].aborted, false);
  await wait(20);
  assert.equal(session.library.selected, "casual");
  assert.equal(session.snapshot().status, "complete");
  assert.equal(session.library.items[0]!.system, "Second edit.");

  // A late delete of the previously selected preset leaves the newer one alone.
  saved = removePreset(session.library, "casual");
  session.selectPreset("technical");
  await wait(20);
  const count = calls.length;
  session.applyLibrary(saved);
  assert.equal(session.library.selected, "technical");
  assert.equal(session.snapshot().status, "complete");
  assert.equal(
    session.library.items.some((p) => p.id === "casual"),
    false,
  );

  // Deleting the preset still in use falls back to General, whatever the save had selected.
  session.applyLibrary({ ...removePreset(session.library, "technical"), selected: "concise" });
  assert.equal(session.library.selected, "general");
  assert.equal(session.snapshot().status, "draft");
  assert.equal(session.snapshot().result, "");
  assert.equal(calls.length, count);
});

test("A10/A21: direction changes respect drafts, cancel stale requests and expire with the window", async () => {
  const calls: Parameters<Generate>[] = [];
  const session = new Session("translate", settings, "", async (...args) => {
    calls.push(args);
    await wait(10);
    return args[1][0]!.content;
  });
  session.edit("draft");
  session.changeLanguage("source", source);
  session.changeLanguage("target", target);
  session.selectPreset("literal");
  assert.equal(calls.length, 0);
  await session.submit();
  assert.match(session.snapshot().result, /Source: English. Target: Simplified Chinese/);
  session.changeLanguage("target", auto);
  session.changeLanguage("source", auto);
  session.changeLanguage("source", auto);
  await wait(20);
  assert.equal(calls.length, 3);
  assert.ok(calls[1]![2].aborted);
  assert.match(session.snapshot().result, /Source: auto. Target: auto/);
  session.changeLanguage("target", target);
  const reopened = new Session("translate", settingsSchema.parse(session.snapshot().settings), "", generate);
  assert.deepEqual(reopened.snapshot().languages, automatic);
  assert.equal(reopened.library.selected, "literal");
  assert.equal(reopened.snapshot().settings.presets.polish.selected, "general");
  session.cancel();
});

test("Fixed-language templates ignore target changes and get no hidden language instructions", async () => {
  const session = new Session("translate", settings, "text", async (_, request) => request[0]!.content);
  const fixed = { ...newPreset(), name: "Fixed", system: "Always translate to French." };
  session.applyLibrary(savePreset(session.library, fixed));
  session.selectPreset(fixed.id);
  await session.submit();
  assert.equal(directionLabel(session.snapshot().settings, automatic), "Target set by preset");
  session.changeLanguage("target", target);
  assert.equal(session.snapshot().result, fixed.system);
  assert.deepEqual(session.snapshot().languages, automatic);
});

test("A05/A20: local HTTP requests match preview across preset switches with no provider changes", async (t) => {
  const requests: { path?: string; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, body: JSON.parse(raw) });
    res.setHeader("Content-Type", "text/event-stream");
    res.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const provider = {
    ...settings.provider,
    kind: "Custom" as const,
    base: `http://127.0.0.1:${address.port}/api`,
  };
  const text = "  {{text}} and parseURL()  ";
  const session = new Session("polish", { ...settings, provider }, text, generate);
  const copy = {
    ...newPreset(builtins.polish[1]),
    system: "Keep the original language.",
    user: "Edit this:\n{{text}}",
  };
  session.applyLibrary(savePreset(session.library, copy));
  for (const id of ["technical", "casual", "professional", copy.id]) {
    const item = session.library.items.find((p) => p.id === id)!;
    const expected = messages("polish", settings, text, automatic, item);
    session.selectPreset(id);
    if (session.snapshot().status === "draft") await session.submit();
    else for (let i = 0; i < 200 && session.snapshot().status === "running"; i++) await wait(5);
    assert.equal(session.snapshot().status, "complete");
    assert.deepEqual(requests.at(-1), {
      path: "/api/chat/completions",
      body: { model: provider.model, stream: true, messages: expected },
    });
  }
  assert.equal(requests.length, 4);
});
