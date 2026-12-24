import assert from "node:assert/strict";
import { defaults, ollamaURL, Provider, Style } from "../src/config";
import { generate, listModels, testConnection } from "../src/service";
import { messages } from "../src/prompts";

async function main() {
  const signal = AbortSignal.timeout(180000);
  const ids = await listModels("Ollama", ollamaURL, signal);
  const model = process.argv[2] ?? ids[0];
  if (!model || !ids.includes(model)) throw Error("Select an installed Ollama model.");
  const provider: Provider = { kind: "Ollama", base: ollamaURL, model };
  console.log("Ollama:", model);
  const probe = await testConnection(provider, signal);
  console.log("Connection test:", probe);
  const source = "we fix the issue with parseURL() yesterday.";
  for (const style of ["Translate", "Technical", "Casual"] as const) {
    const polishStyle: Style = style === "Translate" ? "General" : style;
    const request = messages(
      style === "Translate" ? "translate" : "polish",
      { ...defaults, provider, polishStyle },
      source,
    );
    let chunks = 0;
    const output = await generate(provider, request, signal, () => chunks++);
    assert.ok(chunks > 0);
    assert.equal(request[1]?.content, source);
    console.log(`${style} (${chunks} updates): ${output}`);
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
