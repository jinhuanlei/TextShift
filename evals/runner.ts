import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { defaults, ollamaURL, Provider } from "../src/config";
import { builtins, Preset } from "../src/presets";
import { auto, languages, messages } from "../src/prompts";
import { describeError, Generate } from "../src/service";
import type { EvalCase } from "./cases";
import type { grade } from "./graders";
import type { Trial } from "./report";

export const reportDir = "eval-reports";

export const help = `Usage: npm run eval -- [options]

Runs the synthetic prompt cases with the built-in presets.

  --provider NAME    ollama (default), openai, gemini or claude. A cloud run reads .env.m4.local,
                     sends each case to that service and may incur charges
  --model ID         Model ID. Required for a live run
  --command NAME     polish or translate
  --category NAME    Case category
  --preset ID        Built-in preset ID
  --repeat N         Generations per case and preset (default: 1)
  --holdout          Run only the holdout cases (excluded otherwise)
  --baseline PATH    Compare with a saved report (--compare is an alias)
  --out PATH         New .json report beneath ${reportDir}/ (default: timestamped)
  --review PATH      Rebuild a report from an edited copy with manual verdicts. Offline.
                     Combines only with --baseline and --out
  --dry-run          Print the plan. No network requests or files
  --help             Show this help

Exit code is 0 when the run completes, even with failing trials. Usage, setup and write errors exit 1.`;

export function parseOptions(argv: string[]) {
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      provider: string,
      model: string,
      command: string,
      category: string,
      preset: string,
      repeat: string,
      baseline: string,
      compare: string,
      out: string,
      review: string,
      holdout: boolean,
      "dry-run": boolean,
      help: boolean,
    },
  });
  for (const [name, value] of Object.entries(values))
    if (typeof value === "string" && !value.trim()) throw new Error(`--${name} needs a value.`);
  if (values.baseline && values.compare) throw new Error("Use either --baseline or --compare.");
  const provider = z.enum(["ollama", "openai", "gemini", "claude"]).safeParse(values.provider ?? "ollama");
  if (!provider.success) throw new Error("--provider must be ollama, openai, gemini or claude.");
  const repeat = Number(values.repeat ?? 1);
  if (!/^\d+$/.test(values.repeat ?? "1") || !Number.isSafeInteger(repeat) || repeat < 1)
    throw new Error("--repeat must be a positive integer.");
  const unused = Object.keys(values).filter((key) => !["review", "baseline", "compare", "out"].includes(key));
  if (values.review && !values.help && unused.length)
    throw new Error(`--review cannot be combined with --${unused[0]}.`);
  return {
    provider: provider.data,
    model: values.model,
    command: values.command,
    category: values.category,
    preset: values.preset,
    repeat,
    baseline: values.baseline ?? values.compare,
    out: values.out,
    review: values.review,
    holdout: values.holdout ?? false,
    dryRun: values["dry-run"] ?? false,
    help: values.help ?? false,
  };
}
export type Options = ReturnType<typeof parseOptions>;

function language(code = "auto") {
  if (code === "auto") return auto;
  const found = languages.find((item) => item.code === code);
  if (!found) throw new Error(`Unknown language code: ${code}`);
  return found;
}

// Everything that can be wrong about a selection fails here, before any request.
export function plan(cases: EvalCase[], options: Options) {
  const selected = cases.filter((item) => (item.split === "holdout") === options.holdout);
  const known = {
    command: Object.keys(builtins),
    category: cases.map((item) => item.category),
    preset: Object.values(builtins).flatMap((presets) => presets.map((preset) => preset.id)),
  };
  for (const key of ["command", "category", "preset"] as const) {
    const value = options[key];
    if (value !== undefined && !known[key].includes(value)) throw new Error(`Unknown ${key}: ${value}`);
  }
  const jobs: {
    item: EvalCase;
    preset: Preset;
    source: ReturnType<typeof language>;
    target: ReturnType<typeof language>;
    iteration: number;
  }[] = [];
  for (const item of selected) {
    if (options.command && item.command !== options.command) continue;
    if (options.category && item.category !== options.category) continue;
    for (const id of item.presets) {
      if (options.preset && id !== options.preset) continue;
      const preset = builtins[item.command].find((candidate) => candidate.id === id);
      if (!preset) throw new Error(`Case ${item.id} names an unknown preset: ${id}`);
      const source = language(item.source);
      const target = language(item.target);
      for (let iteration = 1; iteration <= options.repeat; iteration++)
        jobs.push({ item, preset, source, target, iteration });
    }
  }
  if (!jobs.length) throw new Error("No cases match these filters.");
  return jobs;
}
export type Job = ReturnType<typeof plan>[number];

export const promptHash = (preset: Pick<Preset, "system" | "user">) =>
  createHash("sha256")
    .update(JSON.stringify([preset.system, preset.user]))
    .digest("hex");

const tags = z.object({ models: z.array(z.object({ name: z.string().min(1), digest: z.string().min(1) })) });

// listModels() drops the digest, so read the tags here.
export async function modelDigest(model: string | undefined, request: typeof fetch = fetch) {
  const url = ollamaURL.replace(/\/v1$/, "") + "/api/tags";
  let models;
  try {
    const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    models = tags.parse(await response.json()).models;
  } catch (error) {
    throw new Error(`Cannot read installed models from ${url}. Check that Ollama is running.`, {
      cause: error,
    });
  }
  const found = models.find((item) => item.name === model);
  if (!found) {
    const installed = `Installed: ${models.map((item) => item.name).join(", ") || "none"}.`;
    throw new Error(
      model
        ? `Model ${model} is not installed. ${installed}`
        : `--model is required. ${installed}\nUsage: npm run eval -- --model ID (see --help)`,
    );
  }
  return { model: found.name, digest: found.digest };
}

export async function runJobs(
  jobs: Job[],
  provider: Provider,
  io: { generate: Generate; grade: typeof grade; progress?: (line: string) => void },
) {
  const trials: Trial[] = [];
  // Sequential on purpose: parallel requests would distort local latency.
  for (const { item, preset, source, target, iteration } of jobs) {
    const request = messages(item.command, { ...defaults, provider }, item.input, { source, target }, preset);
    let output = "";
    let status: Trial["status"];
    let reasons: string[];
    let durationMs: number | undefined;
    const started = performance.now();
    try {
      output = await io.generate(provider, request, new AbortController().signal, (partial) => {
        output = partial;
      });
      durationMs = performance.now() - started;
      ({ status, reasons } = io.grade(item, output, preset.id));
    } catch (error) {
      status = "error";
      reasons = [
        durationMs === undefined ? describeError(error) : `Grader failed: ${(error as Error).message}`,
      ];
    }
    durationMs = Math.round(durationMs ?? performance.now() - started);
    trials.push({
      item,
      preset: preset.id,
      promptHash: promptHash(preset),
      languages: {
        primary: defaults.primary,
        secondary: defaults.secondary,
        source: source.code,
        target: target.code,
      },
      iteration,
      output,
      durationMs,
      status,
      reasons,
    });
    io.progress?.(
      `[${trials.length}/${jobs.length}] ${item.id} · ${preset.id} #${iteration}: ${status} (${durationMs} ms)`,
    );
  }
  return trials;
}

// Returns an absolute path for a new report, or throws. Reports never leave eval-reports/.
export async function reportPath(root: string, path: string) {
  const base = join(await realpath(root), reportDir);
  const target = resolve(await realpath(root), path);
  const inside = relative(base, target);
  if (!inside || isAbsolute(inside) || inside.split(sep)[0] === ".." || !target.endsWith(".json"))
    throw new Error(`--out must be a .json file beneath ${reportDir}/.`);
  // Reject symlinks in every existing part, so a link cannot redirect the write.
  for (let current = target; current !== dirname(base); current = dirname(current)) {
    const stat = await lstat(current).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat?.isSymbolicLink()) throw new Error(`Report path must not contain symlinks: ${current}`);
    if (stat && current === target) throw new Error(`Report already exists: ${target}`);
  }
  return target;
}

export async function writeReport(root: string, path: string, report: unknown) {
  const target = await reportPath(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  return target;
}
