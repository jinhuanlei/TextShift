import test from "node:test";
import assert from "node:assert/strict";
import type { EvalCase } from "../evals/cases";
import { buildReport, formatReport, parseBaseline, Run, Status, Trial } from "../evals/report";

function item(id: string, extra: Record<string, unknown> = {}): EvalCase {
  return {
    id,
    version: 1,
    command: "polish",
    split: "default",
    category: "question",
    presets: ["general"],
    input: `input ${id}`,
    checks: { keep: ["a"], script: "latin" },
    ...extra,
  } as unknown as EvalCase;
}

function trial(status: Status, iteration = 0, extra: Partial<Trial> = {}): Trial {
  return {
    item: item("p1"),
    preset: "general",
    promptHash: "hash",
    languages: { primary: "en", secondary: "zh-Hans", source: "auto", target: "en" },
    iteration,
    output: `output ${iteration}`,
    durationMs: 10,
    status,
    reasons: status === "fail" ? ["answered the input"] : [],
    ...extra,
  };
}

const run = (trials: Trial[], extra: Partial<Run> = {}): Run => ({
  createdAt: "2026-01-01T00:00:00Z",
  model: "test:1",
  digest: "abc",
  graderVersion: "1",
  trials,
  ...extra,
});

const attempts = (...statuses: Status[]) => statuses.map((status, index) => trial(status, index + 1));

test("One hard failure decides the pair, and errors and reviews are not passes", () => {
  const report = buildReport(
    run([
      ...attempts("pass", "pass", "fail", "error"),
      trial("review", 1, { item: item("p2") }),
      trial("error", 1, { item: item("p3"), durationMs: 90 }),
    ]),
  );
  assert.deepEqual(
    report.summary.outcomes.map((outcome) => outcome.status),
    ["fail", "review", "error"],
  );
  assert.deepEqual(report.summary.trials, { total: 6, pass: 2, fail: 1, review: 1, error: 2 });
  assert.equal(report.summary.groups.pass, 0);
  assert.deepEqual(report.summary.outcomes[2]?.durationMs, { mean: null, max: null });
  assert.deepEqual(report.summary.outcomes[2]?.errorDurationMs, { mean: 90, max: 90 });
  assert.equal(report.trials.length, 6);
  assert.match(formatReport(report), /FAIL p1 \/ general: 1\/4/);
  assert.equal(buildReport(run([])).summary.groups.total, 0);
});

test("Manual verdicts survive saving and reloading, and the summary is recomputed", () => {
  const saved = JSON.parse(JSON.stringify(buildReport(run(attempts("review", "review", "pass", "fail")))));
  assert.equal(saved.reviewQueue.length, 2);
  assert.equal(saved.reviewQueue[0].output, "output 1");
  assert.ok(saved.reviewQueue[0].rubric);
  saved.trials[0].review = { verdict: "pass" };
  saved.trials[1].review = { verdict: "fail", note: "meaning changed" };
  saved.trials[2].review = { verdict: "fail", note: "wrong language" };
  saved.trials[3].review = { verdict: "fail", note: "agreed" };
  saved.summary = "stale";

  const reviewed = buildReport(parseBaseline(saved));
  assert.deepEqual(reviewed.summary.trials, { total: 4, pass: 1, fail: 3, review: 0, error: 0 });
  assert.equal(reviewed.summary.outcomes[0]?.status, "fail");
  assert.equal(reviewed.reviewQueue.length, 0);
  assert.deepEqual(reviewed.trials[1]?.review, { verdict: "fail", note: "meaning changed" });
  assert.equal(reviewed.trials[2]?.status, "pass");

  const again = buildReport(parseBaseline(JSON.stringify(reviewed)));
  assert.deepEqual(again, reviewed);
  const compared = buildReport(run(attempts("pass", "pass", "pass", "pass")), reviewed).comparison!;
  assert.deepEqual(compared.totals.before, { total: 1, pass: 0, fail: 1, review: 0, error: 0 });
});

test("A verdict never turns a hard failure or an error into a pass", () => {
  const review = { verdict: "pass" as const, note: "" };
  const report = buildReport(run([trial("fail", 1, { review }), trial("error", 2, { review })]));
  assert.deepEqual(report.summary.trials, { total: 2, pass: 0, fail: 1, review: 0, error: 1 });
});

test("Reject malformed, duplicate and conflicting baselines, and strip unknown keys", () => {
  const good = run(attempts("review"));
  const reviewed = (status: Status, review: unknown) =>
    run([trial(status, 1, { review: review as Trial["review"] })]);
  const bad: unknown[] = [
    "{not json",
    null,
    { ...good, model: "" },
    run([trial("pass", 1, { durationMs: -1 })]),
    run([trial("pass", 1, { status: "skipped" as Status })]),
    run([trial("pass", 1), trial("pass", 1)]),
    run([trial("pass", 1), trial("pass", 2, { promptHash: "other" })]),
    run([trial("pass", 1), trial("pass", 2, { item: item("p1", { input: "other" }) })]),
    reviewed("review", { verdict: "passed" }),
    reviewed("review", { decision: "pass" }),
    { ...good, trials: [{ ...good.trials[0], reveiw: { verdict: "fail" } }] },
    reviewed("fail", { verdict: "pass" }),
    { ...good, reviewQueue: [{ decision: "fail" }] },
    { ...good, reviewQueue: [{ verdict: "fail" }] },
    reviewed("error", { verdict: "fail" }),
  ];
  for (const raw of bad) assert.throws(() => parseBaseline(raw), /Invalid baseline/);
  assert.throws(() => buildReport(good, {}), /Invalid baseline/);

  const parsed = parseBaseline({ ...good, apiKey: "secret" });
  assert.doesNotMatch(JSON.stringify(parsed), /secret/);
});

test("Compare only unchanged pairs and report prompt and model differences", () => {
  const changes: [string, Record<string, unknown>][] = [
    ["input", { input: "new" }],
    ["checks", { checks: { keep: ["b"] } }],
    ["version", { version: 2 }],
    ["split", { split: "holdout" }],
  ];
  const before = run([
    trial("pass"),
    ...changes.map(([id]) => trial("pass", 0, { item: item(id) })),
    trial("pass", 0, { item: item("language") }),
    trial("pass", 0, { item: item("gone") }),
  ]);
  const after = run(
    [
      // Reordered check keys and a longer preset list leave the pair comparable.
      trial("fail", 0, {
        item: item("p1", { checks: { script: "latin", keep: ["a"] }, presets: ["general", "casual"] }),
        promptHash: "new hash",
      }),
      ...changes.map(([id, change]) => trial("pass", 0, { item: item(id, change) })),
      trial("pass", 0, {
        item: item("language"),
        languages: { ...trial("pass").languages, target: "es" },
      }),
      trial("pass", 0, { item: item("new") }),
    ],
    { model: "test:2", digest: "def" },
  );
  const report = buildReport(after, JSON.stringify(before));
  const comparison = report.comparison!;
  assert.deepEqual(
    comparison.items.map((i) => [i.caseId, i.change]),
    [["p1", "regression"]],
  );
  assert.equal(comparison.totals.before.total, 1);
  assert.deepEqual(
    comparison.incomparable.map((i) => [i.caseId, i.reason, ...i.changed]),
    [
      ["input", "changed", "input"],
      ["checks", "changed", "checks"],
      ["version", "changed", "version"],
      ["split", "changed", "split"],
      ["language", "changed", "languages"],
      ["new", "added"],
      ["gone", "removed"],
    ],
  );
  assert.equal(comparison.promptDifferences[0]?.after, "new hash");
  assert.deepEqual(
    comparison.modelDifferences.map((d) => d.field),
    ["model", "digest"],
  );
  const output = formatReport(report);
  for (const expected of [
    "regression: p1 / general pass -> fail",
    "digest differs: abc -> def",
    "incomparable: 7",
  ])
    assert.ok(output.includes(expected), expected);

  const regraded = buildReport(run([trial("pass")], { graderVersion: "2" }), before).comparison!;
  assert.deepEqual(regraded.incomparable[0]?.changed, ["graderVersion"]);
});

test("Unequal repeats compare a shared window and still surface late failures", () => {
  const report = buildReport(run(attempts("pass", "pass", "fail")), run(attempts("pass")));
  const [result] = report.comparison!.items;
  assert.deepEqual(result?.repeats, { before: 1, after: 3, shared: 1 });
  assert.equal(result?.change, "unchanged");
  assert.deepEqual(result?.all, { before: "pass", after: "fail" });
  assert.equal(result?.lateFailure.after, true);
  assert.match(formatReport(report), /failure beyond the 1 shared repeat\(s\) in current run: p1 \/ general/);

  const unsure = buildReport(run(attempts("error")), run(attempts("pass"))).comparison!;
  assert.equal(unsure.items[0]?.change, "inconclusive");
});
