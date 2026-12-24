import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EvalCase } from "../evals/cases";
import {
  modelDigest,
  parseOptions,
  plan,
  promptHash,
  reportPath,
  runJobs,
  writeReport,
} from "../evals/runner";
import { buildReport, parseBaseline } from "../evals/report";
import { defaults, ollamaURL } from "../src/config";
import { builtins } from "../src/presets";
import { languages, messages } from "../src/prompts";
import type { Generate } from "../src/service";

const item = (id: string, extra: Partial<EvalCase> = {}): EvalCase => ({
  id,
  version: 1,
  command: "polish",
  split: "default",
  category: "question",
  presets: ["general"],
  input: id,
  checks: {},
  ...extra,
});
const cases = [
  item("first", { presets: ["general", "technical"] }),
  item("second", { command: "translate", category: "numbers", target: "es" }),
  item("hidden", { split: "holdout" }),
];
const select = (...argv: string[]) => plan(cases, parseOptions(argv));
const local = { kind: "Ollama" as const, base: ollamaURL, model: "m" };
const pass = () => ({ status: "pass" as const, reasons: [] });

test("options are validated", () => {
  assert.equal(parseOptions([]).model, undefined);
  assert.equal(parseOptions([]).provider, "ollama");
  assert.equal(parseOptions(["--provider", "gemini"]).provider, "gemini");
  assert.throws(() => parseOptions(["--provider", "custom"]), /--provider/);
  assert.equal(parseOptions(["--review", "a.json", "--out", "b.json"]).review, "a.json");
  assert.throws(() => parseOptions(["--review", "a.json", "--model", "m"]), /cannot be combined/);
  assert.equal(parseOptions(["--compare", "a.json"]).baseline, "a.json");
  for (const argv of [["--repeat", "0"], ["--repeat", "1.5"], ["--model", " "], ["--unknown"], ["extra"]])
    assert.throws(() => parseOptions(argv));
  assert.throws(() => parseOptions(["--baseline", "a", "--compare", "b"]));
});

test("holdout is excluded unless requested, and then runs alone", () => {
  assert.deepEqual([...new Set(select().map((job) => job.item.id))], ["first", "second"]);
  assert.deepEqual(
    select("--holdout").map((job) => job.item.id),
    ["hidden"],
  );
});

test("filters combine and bad selections fail", () => {
  const jobs = select("--command", "polish", "--category", "question", "--preset", "technical");
  assert.deepEqual(
    jobs.map((job) => [job.item.id, job.preset.id]),
    [["first", "technical"]],
  );
  assert.throws(() => select("--command", "translate", "--preset", "technical"), /No cases/);
  assert.throws(() => select("--preset", "nope"), /Unknown preset/);
  assert.throws(() => plan([item("bad", { target: "xx" })], parseOptions([])), /language/);
});

test("repeats keep every trial, errors do not stop the run, requests match production", async () => {
  const sent: unknown[] = [];
  const generate: Generate = async (provider, request, _signal, update) => {
    assert.equal(provider.base, ollamaURL);
    sent.push(request);
    if (sent.length === 1) {
      update("partial");
      throw new Error("boom");
    }
    return "done";
  };
  const jobs = select("--command", "translate", "--repeat", "3");
  const trials = await runJobs(jobs, local, { generate, grade: pass });
  assert.equal(sent.length, 3);
  assert.deepEqual(
    trials.map((trial) => [trial.iteration, trial.status, trial.output]),
    [
      [1, "error", "partial"],
      [2, "pass", "done"],
      [3, "pass", "done"],
    ],
  );
  const spanish = languages.find((lang) => lang.code === "es")!;
  const auto = { code: "auto", name: "auto" };
  const settings = { ...defaults, provider: { kind: "Ollama" as const, base: ollamaURL, model: "m" } };
  const preset = builtins.translate[0]!;
  assert.deepEqual(
    sent[0],
    messages("translate", settings, "second", { source: auto, target: spanish }, preset),
  );

  const failing = () => {
    throw new Error("bad check");
  };
  const [graded] = await runJobs(jobs.slice(0, 1), local, { generate, grade: failing });
  assert.equal(graded?.output, "done");
  assert.match(graded!.reasons[0]!, /Grader failed: bad check/);
});

test("prompt hash covers both templates", () => {
  const base = promptHash({ system: "a", user: "b" });
  assert.notEqual(base, promptHash({ system: "x", user: "b" }));
  assert.notEqual(base, promptHash({ system: "a", user: "x" }));
  assert.notEqual(base, promptHash({ system: "ab", user: "" }));
});

test("the digest comes from the installed model", async () => {
  const request = (async () => Response.json({ models: [{ name: "m", digest: "abc" }] })) as typeof fetch;
  assert.deepEqual(await modelDigest("m", request), { model: "m", digest: "abc" });
  await assert.rejects(modelDigest(undefined, request), /--model is required\. Installed: m\./);
  await assert.rejects(modelDigest("other", request), /not installed\. Installed: m\./);
  await assert.rejects(
    modelDigest("m", (async () => new Response("", { status: 500 })) as typeof fetch),
    /Cannot read/,
  );
});

test("reports stay new and inside eval-reports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "textshift-eval-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ["out.json", "eval-reports/../out.json", "/tmp/out.json", "eval-reports/out.txt"])
    await assert.rejects(reportPath(root, path), /beneath/);
  await writeReport(root, "eval-reports/a.json", {});
  await assert.rejects(writeReport(root, "eval-reports/a.json", {}), /already exists/);
  await mkdir(join(root, "elsewhere"));
  await symlink(join(root, "elsewhere"), join(root, "eval-reports", "link"));
  await assert.rejects(reportPath(root, "eval-reports/link/a.json"), /symlinks/);
});

test("a manual verdict survives the save, edit and rebuild roundtrip", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "textshift-eval-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trials = await runJobs(select("--preset", "technical"), local, {
    generate: async () => "done",
    grade: () => ({ status: "review", reasons: [] }),
  });
  const run = { createdAt: "now", model: "m", digest: "d", graderVersion: "1", trials };
  const saved = await writeReport(root, "eval-reports/a.json", buildReport(run));
  const copy = JSON.parse(await readFile(saved, "utf8"));
  copy.trials[0].review = { verdict: "fail", note: "answered" };
  const rebuilt = await writeReport(root, "eval-reports/b.json", buildReport(parseBaseline(copy)));
  const report = buildReport(parseBaseline(JSON.parse(await readFile(rebuilt, "utf8"))));
  assert.equal(report.summary.trials.fail, 1);
  assert.equal(report.trials[0]?.status, "review");
  assert.deepEqual(report.trials[0]?.review, { verdict: "fail", note: "answered" });
  assert.equal(report.reviewQueue.length, 0);
});
