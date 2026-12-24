// Opt-in live checks (npm run test:m4).
import { envFileRule, readEnvFile } from "../evals/env";
import { discoverModels, ModelInfo, testConnection } from "../src/service";
import {
  errorStatus,
  isCloudModel,
  names,
  ollamaSkipReason,
  parseArgs,
  safeId,
  selectModel,
  target,
} from "./m4-selection";

const listLimit = 200;

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch {
    console.log("Usage: npm run test:m4 -- [--list-only] [--provider openai|gemini|claude|ollama|custom]");
    process.exitCode = 2;
    return;
  }
  let env;
  try {
    env = readEnvFile();
  } catch {
    console.log(`FAIL config: ${envFileRule}`);
    process.exitCode = 1;
    return;
  }
  const secrets = Object.entries(env).flatMap(([field, value]) =>
    value && /KEY|URL/.test(field) ? [value.trim()] : [],
  );
  if (!options.listOnly) console.log("Warning: generation checks send short requests and may incur charges.");

  const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
  const report = (status: keyof typeof counts, check: string, detail: string) => {
    counts[status]++;
    console.log(`${status} ${check}: ${detail}`);
  };

  for (const name of options.only ? [options.only] : names) {
    const service = target(name, env);
    if ("skip" in service) {
      report("SKIP", name, service.skip);
      continue;
    }
    if ("invalid" in service) {
      report("FAIL", name, service.invalid);
      continue;
    }
    let models: ModelInfo[] | undefined;
    try {
      models = await discoverModels(service.provider, AbortSignal.timeout(30000));
      if (name === "ollama") models = models.filter((model) => !isCloudModel(model.id));
      report("PASS", `${name} discovery`, `${models.length} models`);
    } catch (error) {
      report("FAIL", `${name} discovery`, errorStatus(error));
    }
    if (options.listOnly) {
      for (const model of models?.slice(0, listLimit) ?? []) console.log(`  ${safeId(model.id, secrets)}`);
      if (models && models.length > listLimit) console.log(`  ... ${models.length - listLimit} more`);
      continue;
    }
    // An explicit cloud model can still be tested without a list; Ollama needs it to prove the model is local.
    if (!models && (!service.model || name === "ollama")) {
      report("SKIP", `${name} generation`, "model discovery failed");
      continue;
    }
    const choice = selectModel(service, models ?? []);
    if ("skip" in choice) {
      report("SKIP", `${name} generation`, choice.skip);
      continue;
    }
    const unsafe = name === "ollama" ? await ollamaSkipReason(choice.model) : undefined;
    if (unsafe) {
      report("SKIP", `${name} generation`, unsafe);
      continue;
    }
    console.log(`INFO ${name}: ${choice.source} model ${safeId(choice.model, secrets)}`);
    for (const protocol of service.protocols) {
      for (const streaming of [true, false]) {
        const check = `${name} ${protocol} ${streaming ? "streaming" : "non-streaming"}`;
        try {
          // The reply is discarded: model output is never printed.
          await testConnection(
            // These checks cover protocols and streaming, and not every model accepts a thinking level.
            { ...service.provider, protocol, streaming, model: choice.model, thinking: "default" },
            AbortSignal.timeout(60000),
          );
          report("PASS", check, "ok");
        } catch (error) {
          report("FAIL", check, errorStatus(error));
        }
      }
    }
  }
  console.log(`Summary: ${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped.`);
  if (counts.FAIL) process.exitCode = 1;
}

main().catch(() => {
  console.log("FAIL: unexpected error (details suppressed).");
  process.exitCode = 1;
});
