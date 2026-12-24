import assert from "node:assert/strict";
import { Command, defaults, ollamaURL, Provider } from "../src/config";
import { generate, listModels, testConnection } from "../src/service";
import { auto, languages, messages } from "../src/prompts";

async function main() {
  const signal = AbortSignal.timeout(180000);
  const ids = await listModels("Ollama", ollamaURL, signal);
  const model = process.argv[2] ?? ids[0];
  if (!model || !ids.includes(model)) throw Error("Select an installed Ollama model.");
  const provider: Provider = { kind: "Ollama", base: ollamaURL, model };
  console.log("Ollama:", model);
  console.log("Connection test:", await testConnection(provider, signal));

  async function run(command: Command, id: string, text: string, target = auto) {
    const settings = { ...defaults, provider };
    const preset = settings.presets[command].items.find((item) => item.id === id);
    assert.ok(preset);
    const request = messages(command, settings, text, { source: auto, target }, preset);
    let chunks = 0;
    const output = await generate(provider, request, signal, () => chunks++);
    console.log(`${command} · ${preset.name} → ${target.name} (${chunks} updates): ${output}`);
    assert.ok(chunks > 0);
    assert.equal(request[1].content, text);
    if (text.includes("parseURL()")) assert.ok(output.includes("parseURL()"));
    return output;
  }

  const text = "we fix the issue with parseURL() yesterday.";
  for (const id of ["technical", "casual", "professional"]) await run("polish", id, text);
  // A question in the source must be edited, not answered. Repeat because model output varies.
  for (const id of ["technical", "general"])
    for (let i = 0; i < 5; i++)
      assert.match((await run("polish", id, "how is you")).trim(), /^how are you( doing)?\?$/i);
  const question = "why parseURL() return null when the url have no scheme";
  const edited = (await run("polish", "technical", question)).trim();
  assert.match(edited, /^why .*\bnull\b.*\?$/i);
  assert.match(
    (await run("polish", "general", "what is the capital of france")).trim(),
    /^what is the capital of france\?$/i,
  );
  assert.match(await run("translate", "general", text), /\p{Script=Han}/u);
  const mixed = "这个 function 的 implementation 有问题，需要修改 parseURL()。";
  assert.doesNotMatch(await run("translate", "technical", mixed), /\p{Script=Han}/u);
  const chinese = languages.find((lang) => lang.code === "zh-Hans")!;
  assert.match(await run("translate", "general", mixed, chinese), /\p{Script=Han}/u);
  const japanese = "明日は会議があります。";
  const automatic = await run("translate", "general", japanese);
  assert.match(automatic, /\p{Script=Han}/u);
  assert.doesNotMatch(automatic, /[\p{Script=Hiragana}\p{Script=Katakana}]/u);
  const casualMixed = "这个 function 的 implementation 有问题，需要 refactor 一下。";
  assert.doesNotMatch(await run("translate", "general", casualMixed), /\p{Script=Han}/u);
  // Explicit third language: check the logged output is Spanish; assert only what is stable.
  const english = "The build completed successfully.";
  const spanish = languages.find((lang) => lang.code === "es")!;
  const translated = await run("translate", "general", english, spanish);
  assert.doesNotMatch(translated, /\p{Script=Han}/u);
  assert.notEqual(translated.trim(), english);
  // This sample previously produced English or Chinese despite the explicit Spanish target.
  const meeting = await run("translate", "general", japanese, spanish);
  assert.match(meeting, /mañana|reunión/iu);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
