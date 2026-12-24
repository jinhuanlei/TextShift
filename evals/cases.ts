import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { builtins } from "../src/presets";
import { languages } from "../src/prompts";

export const scripts = ["Han", "Kana", "Hangul", "Cyrillic", "Arabic", "Latin"] as const;

export const expected = {
  "polish:default": 40,
  "polish:holdout": 10,
  "translate:default": 24,
  "translate:holdout": 6,
} as const;
export const maxDefaultGenerations = 90;
const categories: string[] = [
  "question",
  "instruction",
  "mixed",
  "direction",
  "markdown",
  "facts",
  "numbers",
  "identifiers",
  "tone",
  "already-good",
];

const regex = z.string().refine((source) => {
  try {
    new RegExp(source, "iu");
    return true;
  } catch {
    return false;
  }
}, "Invalid regular expression");
const text = z.string().refine((value) => value.trim().length > 0, "Empty string");

// Plain JSON so the runner can serialize and compare checks between baselines.
const checksSchema = z.strictObject({
  /** Outputs that pass without review, after trimming. Any other output needs review or fails. */
  accept: z.array(text).optional(),
  /** Substrings that must appear verbatim. Code and URLs in the input are always required. */
  keep: z.array(text).optional(),
  /** Each group needs one alternative, ignoring case, such as a prose word or a number format. */
  anyOf: z.array(z.array(text).min(1)).optional(),
  /** Case-insensitive patterns that prove a failure, such as an answer to the input. */
  forbid: z.array(regex).optional(),
  /** Writing system of the output language. Translate only; polish keeps the input scripts. */
  script: z.enum(scripts).optional(),
});
export type Checks = z.infer<typeof checksSchema>;

const code = z.enum(languages.map((language) => language.code) as [string, ...string[]]);
const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  version: z.number().int().positive(),
  command: z.enum(["polish", "translate"]),
  split: z.enum(["default", "holdout"]),
  category: z.string().refine((value) => categories.includes(value), "Unknown category"),
  presets: z.array(z.string()).min(1),
  input: text,
  source: code.optional(),
  target: code.optional(),
  checks: checksSchema,
  /** Criteria for the human reviewer. */
  review: text.optional(),
});
export type EvalCase = z.infer<typeof caseSchema>;

export const normalizeInput = (input: string) =>
  input.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export function validateDataset(rows: unknown[]): EvalCase[] {
  const cases = rows.map((row, index) => {
    const parsed = caseSchema.safeParse(row);
    if (parsed.success) return parsed.data;
    const id = (row as { id?: string } | null)?.id ?? `row ${index + 1}`;
    throw new Error(`Invalid case ${id}: ${z.prettifyError(parsed.error)}`);
  });
  const errors: string[] = [];
  const ids = new Set<string>();
  const inputs = new Map<string, string>();
  for (const item of cases) {
    const fail = (message: string) => errors.push(`${item.id}: ${message}`);
    if (ids.has(item.id)) fail("duplicate ID");
    ids.add(item.id);
    const input = normalizeInput(item.input);
    if (inputs.has(input)) fail(`same input as ${inputs.get(input)}`);
    inputs.set(input, item.id);
    if (new Set(item.presets).size !== item.presets.length) fail("duplicate preset");
    for (const preset of item.presets)
      if (!builtins[item.command].some((builtin) => builtin.id === preset)) fail(`unknown preset ${preset}`);
    if (!item.review) fail("missing review criteria");
    if (item.command === "polish") {
      if (item.source || item.target || item.checks.script) fail("polish has no language settings");
    } else if (!item.checks.script) fail("translate needs a target script");
    // A polish output resembles its input, so such a pattern would fail a faithful edit.
    for (const pattern of item.command === "polish" ? (item.checks.forbid ?? []) : [])
      if (new RegExp(pattern, "iu").test(item.input)) fail(`forbidden pattern ${pattern} matches the input`);
  }

  for (const [key, count] of Object.entries(expected)) {
    const actual = cases.filter((item) => `${item.command}:${item.split}` === key).length;
    if (actual !== count) errors.push(`${key}: expected ${count} cases, found ${actual}`);
  }
  const defaults = cases.filter((item) => item.split === "default");
  for (const command of ["polish", "translate"] as const)
    for (const { id } of builtins[command])
      if (!defaults.some((item) => item.command === command && item.presets.includes(id)))
        errors.push(`${command}/${id}: no default case`);
  for (const category of categories)
    if (!defaults.some((item) => item.category === category)) errors.push(`${category}: no default case`);
  const generations = defaults.reduce((sum, item) => sum + item.presets.length, 0);
  if (generations > maxDefaultGenerations)
    errors.push(`default set needs ${generations} generations, limit ${maxDefaultGenerations}`);

  if (errors.length) throw new Error(`Invalid dataset:\n${errors.join("\n")}`);
  return cases;
}

export function loadCases(): EvalCase[] {
  const directory = join(__dirname, "datasets");
  const rows = readdirSync(directory)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) =>
      readFileSync(join(directory, name), "utf8")
        .split("\n")
        .flatMap((line, index) => {
          if (!line.trim()) return [];
          try {
            return [JSON.parse(line) as unknown];
          } catch (error) {
            throw new Error(`Invalid JSON at ${name}:${index + 1}`, { cause: error });
          }
        }),
    );
  return validateDataset(rows);
}
