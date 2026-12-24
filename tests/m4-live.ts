// Opt-in live checks (npm run test:m4). This is the only code that reads .env.m4.local.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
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

const file = ".env.m4.local";
const listLimit = 200;

function readConfig() {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw new Error("unsafe");
  // Exits non-zero for tracked or unignored files.
  execFileSync("git", ["check-ignore", "-q", file], { stdio: "ignore" });
  return parseEnv(readFileSync(file, "utf8")) as Record<string, string | undefined>;
}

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
    env = readConfig();
  } catch {
    console.log(
      `FAIL config: ${file} must be a Git-ignored regular file that only you can read (chmod 600).`,
    );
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
            { ...service.provider, protocol, streaming, model: choice.model },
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
