import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ollamaURL, Provider } from "../src/provider";
import { generate } from "../src/service";
import { target } from "../tests/m4-selection";
import { loadCases } from "./cases";
import { envFileRule, readEnvFile } from "./env";
import { grade, graderVersion } from "./graders";
import { buildReport, formatReport, parseBaseline, Run } from "./report";
import { help, modelDigest, parseOptions, plan, reportDir, reportPath, runJobs, writeReport } from "./runner";

const root = resolve(__dirname, "..");

const readRun = async (path: string) =>
  parseBaseline(JSON.parse(await readFile(resolve(root, path), "utf8")));

const freshPath = () => `${reportDir}/${new Date().toISOString().replace(/[:.]/g, "-")}.json`;

async function resolveModel(name: ReturnType<typeof parseOptions>["provider"], model?: string) {
  if (name === "ollama") {
    const installed = await modelDigest(model);
    const provider: Provider = { kind: "Ollama", base: ollamaURL, model: installed.model };
    return { provider, digest: installed.digest };
  }
  if (!model) throw new Error("--model is required.");
  let env;
  try {
    env = readEnvFile();
  } catch {
    throw new Error(envFileRule);
  }
  const service = target(name, env);
  if (!("provider" in service)) throw new Error("skip" in service ? service.skip : service.invalid);
  // Cloud services publish no digest.
  return { provider: { ...service.provider, model } as Provider, digest: "cloud" };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) return console.log(help);
  // Read inputs and check the output path before spending time on generation.
  const baseline = options.baseline && !options.dryRun ? await readRun(options.baseline) : undefined;
  const save = async (run: Run, path: string) => {
    const report = buildReport(run, baseline);
    const out = await writeReport(root, path, report);
    console.log(formatReport(report));
    console.log(`Report: ${out}`);
  };
  if (options.review) return save(await readRun(options.review), options.out ?? freshPath());

  const jobs = plan(loadCases(), options);
  console.log(
    `Model: ${options.model ?? "not set"} · ${jobs.length} requests${options.holdout ? " · holdout" : ""}`,
  );
  if (options.dryRun) {
    for (const { item, preset, iteration } of jobs) console.log(`${item.id} · ${preset.id} #${iteration}`);
    return;
  }
  const out = await reportPath(root, options.out ?? freshPath());
  const { provider, digest } = await resolveModel(options.provider, options.model);
  const { model } = provider;
  const createdAt = new Date().toISOString();
  const trials = await runJobs(jobs, provider, { generate, grade, progress: console.log });
  await save({ createdAt, model, digest, graderVersion, trials }, out);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
