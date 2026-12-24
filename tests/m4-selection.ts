// Helpers for the opt-in M4 live tests. Type-only imports keep this free of production code.
import type { Provider } from "../src/provider";
import type { ModelInfo } from "../src/service";

export const names = ["openai", "gemini", "claude", "ollama", "custom"] as const;
export type Name = (typeof names)[number];
type Protocol = NonNullable<Provider["protocol"]>;
const protocols: readonly Protocol[] = ["responses", "chat", "anthropic", "gemini"];

export type Target =
  | { name: Name; skip: string }
  | { name: Name; invalid: string }
  | { name: Name; provider: Omit<Provider, "model">; model?: string; protocols: Protocol[] };

export function parseArgs(args: string[]) {
  let listOnly = false;
  let only: Name | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--list-only") listOnly = true;
    else if (args[i] === "--provider" && !only && names.includes(args[i + 1] as Name))
      only = args[++i] as Name;
    else throw new Error("usage");
  }
  return { listOnly, only };
}

function validBase(value: string) {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    );
  } catch {
    return false;
  }
}

// Each service reads only its own fields, so a key never reaches another host.
export function target(name: Name, env: Record<string, string | undefined>): Target {
  const get = (field: string) => env[field]?.trim() || undefined;
  if (name === "ollama") {
    return {
      name,
      provider: { kind: "Ollama", base: "http://localhost:11434/v1", protocol: "chat" },
      model: get("OLLAMA_MODEL"),
      protocols: ["chat"],
    };
  }
  if (name === "custom") {
    const base = get("CUSTOM_BASE_URL");
    if (!base) return { name, skip: "CUSTOM_BASE_URL is not set" };
    const protocol = get("CUSTOM_PROTOCOL") as Protocol | undefined;
    if (!protocol || !protocols.includes(protocol))
      return { name, invalid: "CUSTOM_PROTOCOL must be responses, chat, anthropic, or gemini" };
    if (!validBase(base)) return { name, invalid: "CUSTOM_BASE_URL is not a plain HTTP(S) base URL" };
    return {
      name,
      provider: { kind: "Custom", base, protocol, apiKey: get("CUSTOM_API_KEY") },
      model: get("CUSTOM_MODEL"),
      protocols: [protocol],
    };
  }
  const cloud = {
    openai: {
      prefix: "OPENAI",
      kind: "OpenAI",
      base: "https://api.openai.com/v1",
      protocols: ["responses", "chat"],
    },
    gemini: {
      prefix: "GEMINI",
      kind: "Gemini",
      base: "https://generativelanguage.googleapis.com/v1beta",
      protocols: ["gemini"],
    },
    claude: {
      prefix: "ANTHROPIC",
      kind: "Claude",
      base: "https://api.anthropic.com/v1",
      protocols: ["anthropic"],
    },
  } as const;
  const service = cloud[name];
  const apiKey = get(`${service.prefix}_API_KEY`);
  if (!apiKey) return { name, skip: `${service.prefix}_API_KEY is not set` };
  return {
    name,
    provider: { kind: service.kind, base: service.base, protocol: service.protocols[0], apiKey },
    model: get(`${service.prefix}_MODEL`),
    protocols: [...service.protocols],
  };
}

// Ordered by preference. Within one pattern the lowest version wins unless newest is set.
type Family = { match: RegExp; newest?: boolean };
const openai: Family[] = [
  { match: /^gpt-5-nano$/ },
  { match: /^gpt-4\.1-nano$/ },
  { match: /^gpt-4o-mini$/ },
  { match: /^gpt-\d+(\.\d+)?-nano$/ },
  { match: /^gpt-4\.1-mini$/ },
  { match: /^gpt-5-mini$/ },
];
// Old Flash-Lite and Haiku versions retire first, so take the newest of these cheap tiers.
const gemini: Family[] = [{ match: /^(models\/)?gemini-\d+(\.\d+)?-flash-lite$/, newest: true }];
const claude: Family[] = [
  { match: /^claude-haiku-\d+(-\d{1,2})?(-\d{8})?$/, newest: true },
  { match: /^claude-\d(-\d)?-haiku-\d{8}$/, newest: true },
];
const families: Record<Protocol, Family[]> = {
  responses: openai,
  chat: openai,
  gemini,
  anthropic: claude,
};

export const isCloudModel = (id: string) => /[:-]cloud$/i.test(id);
// A renamed remote model looks local by ID, so ask the local daemon. Anything uncertain is a skip.
export async function ollamaSkipReason(model: string, fetcher: typeof fetch = fetch) {
  const unverified = "could not verify that the Ollama model is local";
  let info: unknown;
  try {
    const response = await fetcher("http://localhost:11434/api/show", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return unverified;
    info = await response.json();
  } catch {
    return unverified;
  }
  if (typeof info !== "object" || !info || Array.isArray(info)) return unverified;
  const { remote_host, remote_model, capabilities } = info as Record<string, unknown>;
  for (const remote of [remote_host, remote_model]) {
    if (remote === undefined || remote === "") continue;
    return typeof remote === "string" ? "Ollama model is remote" : unverified;
  }
  if (!Array.isArray(capabilities) || !capabilities.every((item) => typeof item === "string"))
    return unverified;
  if (!capabilities.includes("completion")) return "Ollama model does not support completion";
  return undefined;
}

const smallLocal =
  /^(qwen(2\.5|3|3\.5)|llama3(\.[123])?|gemma(2|3|3n|4)|phi(3|4|4-mini)|mistral|granite\d(\.\d)?)(:|$)/;

function localSize(id: string) {
  const size = /:(?:[\w.]*-)?e?(\d+(?:\.\d+)?)([mb])(?![a-z])/i.exec(id);
  if (!size) return id.endsWith(":latest") || !id.includes(":") ? 14 : Infinity;
  return Number(size[1]) / (size[2]!.toLowerCase() === "m" ? 1000 : 1);
}

export function selectModel(
  target: { provider: Pick<Provider, "kind">; model?: string; protocols: Protocol[] },
  models: ModelInfo[],
): { model: string; source: "explicit" | "discovered" } | { skip: string } {
  const local = target.provider.kind === "Ollama";
  if (target.model) {
    if (!local) return { model: target.model, source: "explicit" };
    const wanted = target.model.includes(":") ? target.model : `${target.model}:latest`;
    const found = models.find((m) => m.id === target.model || m.id === wanted);
    if (!found || isCloudModel(found.id)) return { skip: "OLLAMA_MODEL is not an installed local model" };
    return { model: found.id, source: "explicit" };
  }
  const usable = models.filter(
    (m) => m.capability !== "unsupported" && m.lifecycle !== "deprecated" && m.lifecycle !== "retired",
  );
  if (local) {
    const [best] = usable
      .map((m) => m.id)
      .filter((id) => smallLocal.test(id) && !isCloudModel(id) && !/embed|vision|-vl\b/i.test(id))
      .filter((id) => localSize(id) <= 14)
      .sort((a, b) => localSize(a) - localSize(b) || a.localeCompare(b));
    if (best) return { model: best, source: "discovered" };
    return { skip: "no small local text model recognized; set OLLAMA_MODEL" };
  }
  for (const { match, newest } of families[target.protocols[0]!]) {
    const ids = usable
      .map((m) => m.id)
      .filter((id) => match.test(id))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    const model = newest ? ids.at(-1) : ids[0];
    if (model) return { model, source: "discovered" };
  }
  return { skip: "no inexpensive stable model recognized; set the model field explicitly" };
}

// Model IDs come from remote services, so print only plain ones that cannot carry a credential or URL.
export function safeId(id: string, secrets: readonly string[]) {
  const leaks = secrets.some((secret) => {
    const size = Math.min(6, secret.length);
    for (let i = 0; size && i + size <= secret.length; i++)
      if (id.includes(secret.slice(i, i + size))) return true;
    return false;
  });
  const plain = /^[\w.:/-]{1,100}$/.test(id) && !id.includes("://");
  return plain && !leaks && !/(^|[^a-z])sk-|AIza/i.test(id) ? id : "[redacted]";
}

// Return only fixed labels. Error messages may quote responses, URLs, or keys.
export function errorStatus(error: unknown) {
  if (!(error instanceof Error)) return "unknown-error";
  if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
  if (error instanceof SyntaxError || error.name === "ZodError") return "invalid-response";
  const status = (error as { status?: unknown }).status;
  const text = `${typeof status === "number" ? `HTTP ${status} ` : ""}${error.message}`;
  const labels: [RegExp, string][] = [
    [/HTTP 401|authenticat|invalid (api )?key/i, "authentication-failed"],
    [/HTTP 403|access denied|permission/i, "permission-denied"],
    [/HTTP 404|not found/i, "not-found"],
    [/HTTP 429|rate limit|quota/i, "rate-limited"],
    [/HTTP 5\d\d/i, "server-error"],
    [/HTTP 4\d\d/i, "request-rejected"],
    [/interrupted|ended early|truncated|incomplete/i, "incomplete-response"],
    [/no text|empty/i, "empty-response"],
    [/invalid|malformed|expected/i, "invalid-response"],
    [/fetch failed|cannot reach|network/i, "unreachable"],
  ];
  return labels.find(([match]) => match.test(text))?.[1] ?? "unknown-error";
}
