import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { EvalCase } from "./cases";

export type Status = "pass" | "fail" | "review" | "error";
export type Trial = {
  item: EvalCase;
  preset: string;
  promptHash: string;
  languages: { primary: string; secondary: string; source: string; target: string };
  iteration: number;
  output: string;
  durationMs: number;
  status: Status;
  reasons: string[];
  // Manual verdict, added by hand in a copy of the saved report. `status` keeps the automatic result.
  review?: { verdict: "pass" | "fail"; note: string };
};
export type Run = {
  createdAt: string;
  model: string;
  digest: string;
  graderVersion: string;
  trials: Trial[];
};

export type Counts = { total: number; pass: number; fail: number; review: number; error: number };
export type Outcome = {
  caseId: string;
  version: number;
  command: EvalCase["command"];
  split: EvalCase["split"];
  category: string;
  preset: string;
  status: Status;
  attempts: Counts;
  // Latency of attempts that returned output. Failed requests are reported apart.
  durationMs: { mean: number | null; max: number | null };
  errorDurationMs: { mean: number | null; max: number | null };
};

// An attempt still waiting for a manual verdict. To record one, add
// `"review": { "verdict": "pass" | "fail", "note": "..." }` to the matching entry of `trials` in a copy of the report.
// A fail verdict may also be added to an attempt that passed the automatic checks.
export type ReviewRequest = {
  caseId: string;
  preset: string;
  iteration: number;
  rubric: string;
  command: EvalCase["command"];
  languages: Trial["languages"];
  input: string;
  output: string;
  reasons: string[];
};

type Pair = { caseId: string; preset: string };
export type ComparisonItem = Pair & {
  repeats: { before: number; after: number; shared: number };
  // Outcomes over the first `shared` attempts of each side, so unequal repeats compare fairly.
  before: Status;
  after: Status;
  // Outcomes and counts over every attempt.
  all: { before: Status; after: Status };
  attempts: { before: Counts; after: Counts };
  change: "regression" | "improvement" | "inconclusive" | "unchanged";
  // A failure past the shared window: it is not part of `change`.
  lateFailure: { before: boolean; after: boolean };
};
export type Comparison = {
  items: ComparisonItem[];
  totals: { before: Counts; after: Counts };
  incomparable: (Pair & { reason: "added" | "removed" | "changed"; changed: string[] })[];
  promptDifferences: (Pair & { before: string; after: string })[];
  modelDifferences: { field: "model" | "digest"; before: string; after: string }[];
};

export type Report = Run & {
  summary: { trials: Counts; groups: Counts; outcomes: Outcome[] };
  reviewQueue: ReviewRequest[];
  comparison?: Comparison;
};

const statusSchema = z.enum(["pass", "fail", "review", "error"]);
const text = z.string().min(1);
// Strict, so that a misspelled `review` key is reported instead of silently dropping a verdict.
const trialSchema = z.strictObject({
  // Loose: case metadata that this module does not read is preserved.
  item: z.looseObject({
    id: text,
    version: z.number(),
    command: z.enum(["polish", "translate"]),
    split: z.enum(["default", "holdout"]),
    category: z.string(),
    presets: z.array(z.string()),
    input: z.string(),
    source: z.string().optional(),
    target: z.string().optional(),
    checks: z.record(z.string(), z.unknown()),
    review: z.string().optional(),
  }),
  preset: text,
  promptHash: text,
  languages: z.object({ primary: z.string(), secondary: z.string(), source: z.string(), target: z.string() }),
  iteration: z.number().int().nonnegative(),
  output: z.string(),
  durationMs: z.number().nonnegative(),
  status: statusSchema,
  reasons: z.array(z.string()),
  review: z.strictObject({ verdict: z.enum(["pass", "fail"]), note: z.string().default("") }).optional(),
});
const runSchema = z.object({
  createdAt: text,
  model: text,
  digest: text,
  graderVersion: text,
  trials: z.array(trialSchema),
  // The queue is a worklist. A verdict written there would be dropped silently, so it is rejected.
  reviewQueue: z
    .array(
      z
        .looseObject({})
        .refine(
          (entry) => entry.decision == null && !("verdict" in entry) && !("review" in entry),
          'put the verdict on the matching "trials" entry as "review": { "verdict", "note" }',
        ),
    )
    .optional(),
});

const groupKey = (trial: Trial) => JSON.stringify([trial.item.id, trial.preset]);
// Drops `undefined` members, as saving to JSON would.
const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

/** Validate a saved report or run (parsed value or JSON text). Summaries in the input are ignored. */
export function parseBaseline(raw: unknown): Run {
  let data = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      // The parser message can quote the file contents, so it is not repeated.
      throw new Error("Invalid baseline: not valid JSON.");
    }
  }
  const parsed = runSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid baseline: ${issues.join("; ")}`);
  }
  const saved: Run & { reviewQueue?: unknown } = parsed.data;
  delete saved.reviewQueue;
  const run: Run = saved;

  const attempts = new Set<string>();
  const items = new Map<string, unknown>();
  const groups = new Map<string, Trial>();
  for (const trial of run.trials) {
    const { item, preset, iteration } = trial;
    const name = `${item.id} / ${preset} #${iteration}`;
    const key = JSON.stringify([item.id, preset, iteration]);
    if (attempts.has(key)) throw new Error(`Invalid baseline: duplicate attempt ${name}.`);
    attempts.add(key);
    if (trial.review && trial.status === "error")
      throw new Error(`Invalid baseline: cannot review failed request ${name}.`);
    if (trial.review?.verdict === "pass" && trial.status === "fail")
      throw new Error(`Invalid baseline: review cannot pass the hard failure ${name}.`);

    if (items.has(item.id) && !isDeepStrictEqual(items.get(item.id), json(item)))
      throw new Error(`Invalid baseline: conflicting definitions of case ${item.id}.`);
    items.set(item.id, json(item));

    const first = groups.get(groupKey(trial)) ?? trial;
    if (first.promptHash !== trial.promptHash || !isDeepStrictEqual(first.languages, trial.languages))
      throw new Error(`Invalid baseline: inconsistent prompt or languages at ${name}.`);
    groups.set(groupKey(trial), first);
  }

  return run;
}

// The automatic status combined with the manual verdict. Errors and hard failures cannot be overridden.
function effective({ status, review }: Trial): Status {
  if (status === "error" || status === "fail") return status;
  return review?.verdict ?? status;
}

function count(statuses: Status[]): Counts {
  const counts: Counts = { total: statuses.length, pass: 0, fail: 0, review: 0, error: 0 };
  for (const status of statuses) counts[status]++;
  return counts;
}

// One hard failure decides the outcome; it is never averaged away.
function verdict(trials: Trial[]): Status {
  const counts = count(trials.map(effective));
  return counts.fail ? "fail" : counts.error ? "error" : counts.review ? "review" : "pass";
}

function latency(trials: Trial[]) {
  if (!trials.length) return { mean: null, max: null };
  const times = trials.map((trial) => trial.durationMs);
  return { mean: times.reduce((sum, time) => sum + time, 0) / times.length, max: Math.max(...times) };
}

function group(trials: Trial[]): Map<string, [Trial, ...Trial[]]> {
  const groups = new Map<string, [Trial, ...Trial[]]>();
  for (const trial of [...trials].sort((a, b) => a.iteration - b.iteration)) {
    const found = groups.get(groupKey(trial));
    if (found) found.push(trial);
    else groups.set(groupKey(trial), [trial]);
  }
  return groups;
}

function differences(before: Run, after: Run, a: Trial, b: Trial): string[] {
  const fields = (run: Run, { item, languages }: Trial) => ({
    command: item.command,
    split: item.split,
    version: item.version,
    input: item.input,
    source: item.source,
    target: item.target,
    checks: item.checks,
    review: item.review,
    languages,
    graderVersion: run.graderVersion,
  });
  const old = fields(before, a);
  const now = fields(after, b);
  return (Object.keys(now) as (keyof typeof now)[]).filter(
    (field) => !isDeepStrictEqual(json(old[field]), json(now[field])),
  );
}

function compare(before: Run, after: Run): Comparison {
  const old = group(before.trials);
  const current = group(after.trials);
  const comparison: Comparison = {
    items: [],
    totals: { before: count([]), after: count([]) },
    incomparable: [],
    promptDifferences: [],
    modelDifferences: (["model", "digest"] as const)
      .filter((field) => before[field] !== after[field])
      .map((field) => ({ field, before: before[field], after: after[field] })),
  };
  const matched: { before: Status; after: Status }[] = [];
  for (const [key, trials] of current) {
    const [first] = trials;
    const pair = { caseId: first.item.id, preset: first.preset };
    const previous = old.get(key);
    if (!previous) {
      comparison.incomparable.push({ ...pair, reason: "added", changed: [] });
      continue;
    }
    const changed = differences(before, after, previous[0], first);
    if (changed.length) {
      comparison.incomparable.push({ ...pair, reason: "changed", changed });
      continue;
    }
    if (previous[0].promptHash !== first.promptHash)
      comparison.promptDifferences.push({ ...pair, before: previous[0].promptHash, after: first.promptHash });

    const shared = Math.min(previous.length, trials.length);
    const a = verdict(previous.slice(0, shared));
    const b = verdict(trials.slice(0, shared));
    matched.push({ before: a, after: b });
    const late = (side: Trial[]) => side.slice(shared).some((trial) => effective(trial) === "fail");
    comparison.items.push({
      ...pair,
      repeats: { before: previous.length, after: trials.length, shared },
      before: a,
      after: b,
      all: { before: verdict(previous), after: verdict(trials) },
      attempts: { before: count(previous.map(effective)), after: count(trials.map(effective)) },
      change:
        a === b
          ? "unchanged"
          : a === "pass" && b === "fail"
            ? "regression"
            : a === "fail" && b === "pass"
              ? "improvement"
              : "inconclusive",
      lateFailure: { before: late(previous), after: late(trials) },
    });
  }
  for (const [key, [first]] of old)
    if (!current.has(key))
      comparison.incomparable.push({
        caseId: first.item.id,
        preset: first.preset,
        reason: "removed",
        changed: [],
      });
  comparison.totals = {
    before: count(matched.map((item) => item.before)),
    after: count(matched.map((item) => item.after)),
  };
  return comparison;
}

export function buildReport(run: Run, baseline?: unknown): Report {
  const outcomes = [...group(run.trials).values()].map((trials): Outcome => {
    const [{ item, preset }] = trials;
    return {
      caseId: item.id,
      version: item.version,
      command: item.command,
      split: item.split,
      category: item.category,
      preset,
      status: verdict(trials),
      attempts: count(trials.map(effective)),
      durationMs: latency(trials.filter((trial) => trial.status !== "error")),
      errorDurationMs: latency(trials.filter((trial) => trial.status === "error")),
    };
  });
  return {
    ...run,
    summary: {
      trials: count(run.trials.map(effective)),
      groups: count(outcomes.map((outcome) => outcome.status)),
      outcomes,
    },
    reviewQueue: run.trials
      .filter((trial) => effective(trial) === "review")
      .map((trial) => ({
        caseId: trial.item.id,
        preset: trial.preset,
        iteration: trial.iteration,
        rubric:
          trial.item.review ??
          "Fail if the output answers or follows the input, changes its meaning or facts, or uses an unintended language.",
        command: trial.item.command,
        languages: trial.languages,
        input: trial.item.input,
        output: trial.output,
        reasons: trial.reasons,
      })),
    ...(baseline === undefined ? {} : { comparison: compare(parseBaseline(baseline), run) }),
  };
}

const tally = (c: Counts) =>
  `${c.pass} pass, ${c.fail} fail, ${c.review} review, ${c.error} error (${c.total})`;

export function formatReport(report: Report): string {
  const lines = [
    `Model: ${report.model} (${report.digest})`,
    `Attempts: ${tally(report.summary.trials)}`,
    `Case/preset pairs: ${tally(report.summary.groups)}`,
  ];
  for (const { status, caseId, preset, attempts } of report.summary.outcomes)
    if (status === "fail" || status === "error")
      lines.push(`  ${status.toUpperCase()} ${caseId} / ${preset}: ${attempts[status]}/${attempts.total}`);
  if (report.reviewQueue.length) lines.push(`Manual review: ${report.reviewQueue.length} attempt(s) queued`);

  const comparison = report.comparison;
  if (!comparison) return lines.join("\n");
  lines.push(
    `Baseline, ${comparison.items.length} comparable pair(s) over shared repeats:`,
    `  before: ${tally(comparison.totals.before)}`,
    `  after:  ${tally(comparison.totals.after)}`,
  );
  for (const { field, before, after } of comparison.modelDifferences)
    lines.push(`  ${field} differs: ${before} -> ${after}`);
  if (comparison.promptDifferences.length)
    lines.push(
      `  prompt differs: ${comparison.promptDifferences.map((d) => `${d.caseId} / ${d.preset}`).join(", ")}`,
    );
  for (const item of comparison.items) {
    const name = `${item.caseId} / ${item.preset}`;
    if (item.change !== "unchanged") lines.push(`  ${item.change}: ${name} ${item.before} -> ${item.after}`);
    const { before, after, shared } = item.repeats;
    if (item.lateFailure.before || item.lateFailure.after) {
      const side = item.lateFailure.after
        ? item.lateFailure.before
          ? "both runs"
          : "current run"
        : "baseline";
      lines.push(
        `  failure beyond the ${shared} shared repeat(s) in ${side}: ${name} (${before} vs ${after} repeats)`,
      );
    }
  }
  if (comparison.incomparable.length) {
    lines.push(`  incomparable: ${comparison.incomparable.length}`);
    for (const { caseId, preset, reason, changed } of comparison.incomparable)
      lines.push(`    ${reason} ${caseId} / ${preset}${changed.length ? ` (${changed.join(", ")})` : ""}`);
  }
  return lines.join("\n");
}
