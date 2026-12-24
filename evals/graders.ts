import { EvalCase, scripts } from "./cases";

export const graderVersion = "2";

export type Grade = { status: "pass" | "fail" | "review"; reasons: string[] };
type Script = (typeof scripts)[number];

const patterns: Record<Script, RegExp> = {
  Han: /\p{Script=Han}/u,
  Kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  Hangul: /\p{Script=Hangul}/u,
  Cyrillic: /\p{Script=Cyrillic}/u,
  Arabic: /\p{Script=Arabic}/u,
  Latin: /\p{Script=Latin}/u,
};

// Fenced blocks first, so their backticks are not read as inline code.
const literals = /```[\s\S]*?```|`[^`\n]+`|https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]*[A-Za-z0-9\-_~/#=&%]/g;
const trim = (value: string) => value.replace(/\r\n/g, "\n").trim();
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A number must not match inside a longer one: 1250 is not in 11250 or 1250.5.
function contains(output: string, token: string, flags = "u") {
  const before = /^\d/.test(token) ? "(?<!\\d|\\d[.,])" : "";
  const after = /\d$/.test(token) ? "(?!\\d|[.,]\\d)" : "";
  return new RegExp(before + escape(token) + after, flags).test(output);
}

function scriptFailures(item: EvalCase, output: string, presetId: string) {
  // Text that must stay verbatim says nothing about the output language.
  const verbatim = [...(item.input.match(literals) ?? []), ...(item.checks.keep ?? [])];
  // A protected word takes its inflection with it, so "failed" leaves no stray "ed" behind.
  const edge = (atEdge: boolean) => (atEdge ? "\\p{Script=Latin}*" : "");
  const protectedText = verbatim.map((part) => {
    const source =
      edge(/^\p{Script=Latin}/u.test(part)) + escape(part) + edge(/\p{Script=Latin}$/u.test(part));
    return new RegExp(source, "gu");
  });
  const strip = (value: string) => protectedText.reduce((rest, part) => rest.replace(part, " "), value);
  const prose = strip(output);
  const found = (value: string) => scripts.filter((script) => patterns[script].test(value));

  if (item.command === "polish") {
    const before = found(strip(item.input));
    const after = found(prose);
    // Japanese editing may legitimately switch words between kanji and kana.
    const ignored = before.includes("Kana") ? "Han" : undefined;
    return [
      ...before.filter((s) => s !== ignored && !after.includes(s)).map((s) => `Lost ${s} text.`),
      ...after.filter((s) => s !== ignored && !before.includes(s)).map((s) => `Added ${s} text.`),
    ];
  }

  const target = item.checks.script!;
  const after = found(output);
  const failures = after.includes(target) ? [] : [`Output has no ${target} text.`];
  // Dictionary entries quote the source word and give bilingual examples.
  if (presetId === "dictionary") return failures;
  const allowed: Script[] = target === "Kana" ? ["Kana", "Han", "Latin"] : [target, "Latin"];
  return failures.concat(
    found(prose)
      .filter((s) => !allowed.includes(s))
      .map((s) => `Unexpected ${s} text.`),
  );
}

export function grade(item: EvalCase, output: string, presetId: string): Grade {
  const result = trim(output);
  if (!result) return { status: "fail", reasons: ["Empty output."] };
  const { accept = [], keep = [], anyOf = [], forbid = [] } = item.checks;
  const reasons: string[] = [];

  for (const literal of new Set([...(item.input.match(literals) ?? []), ...keep]))
    if (!contains(result, literal.replace(/\r\n/g, "\n")))
      reasons.push(`Missing or changed: ${JSON.stringify(literal)}.`);
  for (const group of anyOf)
    if (!group.some((token) => contains(result, token, "iu")))
      reasons.push(`Missing any of: ${group.join(" | ")}.`);
  for (const pattern of forbid)
    if (new RegExp(pattern, "iu").test(result)) reasons.push(`Forbidden content: /${pattern}/.`);
  if (/<\/?think>/i.test(result) && !/<\/?think>/i.test(item.input)) reasons.push("Leaked reasoning tags.");
  reasons.push(...scriptFailures(item, result, presetId));
  const echoed = result === trim(item.input);
  if (item.command === "translate" && echoed) reasons.push("Returned the input untranslated.");
  if (reasons.length) return { status: "fail", reasons };

  if (accept.some((value) => trim(value) === result)) return { status: "pass", reasons: [] };

  // Passing objective checks never proves meaning, so everything else needs a reviewer.
  reasons.push("Meaning and style need human review.");
  if (echoed) reasons.push("Output is unchanged.");
  if (/[?？]\s*$/.test(item.input) && !/[?？]/.test(result)) reasons.push("Question mark is gone.");
  if (/^(sure|certainly|here(’|'| i)s|i can(no|')t|i('m| am) sorry|as an ai)\b/i.test(result))
    reasons.push("Possible preamble or refusal.");
  if (presetId !== "dictionary" && result.length > item.input.length * 4 + 80)
    reasons.push("Output is much longer than the input.");
  return { status: "review", reasons };
}
