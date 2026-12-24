import assert from "node:assert/strict";
import test from "node:test";
import { errorStatus, names, ollamaSkipReason, parseArgs, safeId, selectModel, target } from "./m4-selection";

const env = {
  OPENAI_API_KEY: "sk-fake-openai-000000",
  GEMINI_API_KEY: "fake-gemini-111111",
  ANTHROPIC_API_KEY: "fake-anthropic-222222",
  CUSTOM_BASE_URL: "https://example.test/proxy/v1",
  CUSTOM_PROTOCOL: "chat",
  CUSTOM_API_KEY: "fake-custom-333333",
};

function ready(name: (typeof names)[number], fields: Record<string, string> = env) {
  const result = target(name, fields);
  assert.ok("provider" in result);
  return result;
}

const list = (...ids: string[]) => ids.map((id) => ({ id }));

test("each service gets only its own key and official address", () => {
  const expected = {
    openai: ["https://api.openai.com/v1", env.OPENAI_API_KEY],
    gemini: ["https://generativelanguage.googleapis.com/v1beta", env.GEMINI_API_KEY],
    claude: ["https://api.anthropic.com/v1", env.ANTHROPIC_API_KEY],
    ollama: ["http://localhost:11434/v1", undefined],
    custom: [env.CUSTOM_BASE_URL, env.CUSTOM_API_KEY],
  };
  for (const name of names) {
    const { provider } = ready(name);
    assert.deepEqual([provider.base, provider.apiKey], expected[name]);
  }
  assert.deepEqual(ready("openai").protocols, ["responses", "chat"]);
});

test("unconfigured services are skipped and bad custom settings fail", () => {
  for (const name of ["openai", "gemini", "claude", "custom"] as const) assert.ok("skip" in target(name, {}));
  assert.ok("invalid" in target("custom", { CUSTOM_BASE_URL: env.CUSTOM_BASE_URL }));
  assert.ok("invalid" in target("custom", { CUSTOM_BASE_URL: "file:///x", CUSTOM_PROTOCOL: "chat" }));
  assert.equal(ready("custom", { ...env, CUSTOM_API_KEY: "" }).provider.apiKey, undefined);
});

test("selects cheap stable models and skips when unsure", () => {
  const pick = (name: (typeof names)[number], ...ids: string[]) => {
    const result = selectModel(ready(name), list(...ids));
    return "model" in result ? result.model : undefined;
  };
  assert.equal(
    pick("openai", "gpt-9", "gpt-9-nano", "gpt-4o-mini", "gpt-4o-mini-audio-preview"),
    "gpt-4o-mini",
  );
  assert.equal(pick("openai", "gpt-9", "gpt-5-nano-2025-08-07"), undefined);
  assert.equal(
    pick("gemini", "models/gemini-2.5-flash-lite", "models/gemini-3.1-flash-lite", "models/gemini-9-pro"),
    "models/gemini-3.1-flash-lite",
  );
  assert.equal(
    pick("claude", "claude-3-haiku-20240307", "claude-haiku-4-5-20251001", "claude-opus-5-6"),
    "claude-haiku-4-5-20251001",
  );
  assert.equal(pick("ollama", "qwen3.5:9b", "llama3.2:1b", "nomic-embed-text:latest"), "llama3.2:1b");
  assert.equal(pick("ollama", "gemma3:27b", "qwen3:480b-cloud", "unknown:1b"), undefined);
  assert.equal(pick("custom", "vendor/anything"), undefined);
  const retired = [{ id: "gpt-5-nano", lifecycle: "retired" as const }];
  assert.ok("skip" in selectModel(ready("openai"), retired));
});

test("explicit models win, but Ollama requires an installed local one", () => {
  const openai = ready("openai", { ...env, OPENAI_MODEL: "my-model" });
  assert.deepEqual(selectModel(openai, list("gpt-5-nano")), { model: "my-model", source: "explicit" });
  const ollama = (model: string) => selectModel(ready("ollama", { OLLAMA_MODEL: model }), list("a:latest"));
  assert.deepEqual(ollama("a"), { model: "a:latest", source: "explicit" });
  assert.ok("skip" in ollama("missing"));
  assert.ok("skip" in selectModel(ready("ollama", { OLLAMA_MODEL: "b:cloud" }), list("b:cloud")));
});

const fake = (body: string, status = 200) => (async () => new Response(body, { status })) as typeof fetch;
const show = (info: unknown) => ollamaSkipReason("alias:1b", fake(JSON.stringify(info)));
const completion = ["completion", "vision", "tools", "thinking"];
const unverified = "could not verify that the Ollama model is local";

test("Ollama check sends only the model ID to the fixed local endpoint", async () => {
  const fetcher = (async (url, init) => {
    assert.equal(url, "http://localhost:11434/api/show");
    const { signal, ...rest } = init!;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(rest, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"model":"qwen3.5:9b"}',
      redirect: "error",
      credentials: "omit",
    });
    return Response.json({ capabilities: completion });
  }) as typeof fetch;
  assert.equal(await ollamaSkipReason("qwen3.5:9b", fetcher), undefined);
});

test("Ollama check rejects remote aliases and non-completion models", async () => {
  for (const remote of [{ remote_host: "https://ollama.com:443" }, { remote_model: "big" }])
    assert.equal(await show({ ...remote, capabilities: completion }), "Ollama model is remote");
  assert.equal(await show({ capabilities: ["embedding"] }), "Ollama model does not support completion");
});

test("Ollama check skips when the answer is uncertain", async () => {
  for (const info of [
    null,
    [],
    {},
    { capabilities: "completion" },
    { capabilities: ["completion", 1] },
    { capabilities: completion, remote_host: null },
    { capabilities: completion, remote_model: {} },
  ])
    assert.equal(await show(info), unverified, JSON.stringify(info));
  const failed = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const local = JSON.stringify({ capabilities: completion });
  for (const fetcher of [fake("not json"), fake(local, 404), fake(local, 500), failed])
    assert.equal(await ollamaSkipReason("alias:1b", fetcher), unverified);
});

test("output never carries credentials, URLs, or error text", () => {
  const secrets = [env.OPENAI_API_KEY, env.CUSTOM_BASE_URL];
  assert.equal(safeId("models/gemini-2.5-flash-lite", secrets), "models/gemini-2.5-flash-lite");
  for (const id of [env.OPENAI_API_KEY, "m-openai-0", "https://x.test", "example.test", "a b", "a\nb"])
    assert.equal(safeId(id, secrets), "[redacted]", id);
  const leak = `${env.OPENAI_API_KEY} at ${env.CUSTOM_BASE_URL}`;
  assert.equal(errorStatus(new Error(leak)), "unknown-error");
  assert.equal(errorStatus(new Error(`Service returned HTTP 500 ${leak}`)), "server-error");
  assert.equal(errorStatus(Object.assign(new Error(leak), { status: 401 })), "authentication-failed");
  assert.equal(errorStatus(new DOMException(leak, "TimeoutError")), "timeout");
  assert.equal(errorStatus(leak), "unknown-error");
});

test("rejects unknown arguments", () => {
  assert.deepEqual(parseArgs(["--list-only", "--provider", "claude"]), { listOnly: true, only: "claude" });
  for (const args of [["--provider"], ["--provider", "other"], ["--retry"]])
    assert.throws(() => parseArgs(args));
});
