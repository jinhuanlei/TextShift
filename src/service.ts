import { createParser } from "eventsource-parser";
import { z } from "zod";
import {
  authHeaders,
  completeText,
  generationBody,
  ServiceError,
  streamStep,
  thinkingOptions,
} from "./protocol";
import { generationURL, normalizeURL, Protocol, protocolOf, Provider, providerSchema } from "./provider";
import { Message } from "./prompts";

export { ServiceError };
export type { ErrorCategory } from "./protocol";

export function describeError(error: unknown) {
  if (error instanceof ServiceError) return error.message;
  if (error instanceof Error && error.name === "TimeoutError")
    return "The request timed out. Check the service and retry.";
  if (error instanceof z.ZodError) return "Invalid service settings. Check the address, model, and API key.";
  if (error instanceof SyntaxError) return "Invalid response. Check the protocol and endpoint.";
  return "Cannot reach the service. Check the address and make sure the server is running.";
}

// Reads a bounded prefix of an error body, only to classify it.
async function errorHint(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let hint = "";
  try {
    while (hint.length < 4096) {
      const chunk = await reader.read();
      if (chunk.done) break;
      hint += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    // The status code still classifies the failure.
  }
  await reader.cancel().catch(() => {});
  return hint;
}

async function httpError(response: Response) {
  const hint = await errorHint(response);
  let status = response.status;
  // Gemini reports an invalid key as HTTP 400.
  if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(hint)) status = 401;
  if (status === 400 && /model_not_found|model[^"]{0,80}(not found|does not exist)/i.test(hint)) status = 404;
  if (status === 401)
    return new ServiceError("Authentication required. Check the API key for this service.", "auth");
  if (status === 403)
    return new ServiceError("Access denied. Check the account or server permissions.", "permission");
  if (status === 404)
    return new ServiceError("Endpoint or model not found. Check the URL and model ID.", "model");
  if (status === 429) return new ServiceError("Rate limit reached. Retry later.", "rate_limit");
  return new ServiceError(
    `Service returned HTTP ${status}. Check the server and retry.`,
    status === 408 || status === 504 ? "timeout" : status >= 500 ? "server" : "response",
    status,
  );
}

// Caller aborts and timeouts pass through unchanged. Everything else gets a category.
function transportError(error: unknown, signal: AbortSignal, fallback: ServiceError) {
  if (signal.aborted) return signal.reason;
  return error instanceof ServiceError ? error : fallback;
}

// Never follows redirects (they could forward the API key) and never retries.
async function request(url: string, options: RequestInit & { signal: AbortSignal }) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: "error" });
  } catch (e) {
    const offline = "Cannot reach the service. Check the address and make sure the server is running.";
    throw transportError(e, options.signal, new ServiceError(offline, "network"));
  }
  if (!response.ok) throw await httpError(response);
  return response;
}

async function readJSON(response: Response, signal: AbortSignal): Promise<unknown> {
  let body;
  try {
    body = await response.text();
  } catch (e) {
    const message = "The response was interrupted. Retry the request.";
    throw transportError(e, signal, new ServiceError(message, "interrupted"));
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new ServiceError("Invalid response. Check the protocol and endpoint.");
  }
}

export type ModelInfo = {
  id: string;
  name?: string;
  capability?: "text" | "unsupported" | "unknown";
  lifecycle?: "active" | "deprecated" | "retired" | "unknown";
};

const id = z.string().trim().min(1);
const label = z.string().optional().catch(undefined);
const cursor = z.string().nullish();
const ollamaPage = z.object({ models: z.array(z.object({ name: id })) });
const openaiPage = z.object({
  data: z.array(z.object({ id })),
  has_more: z.boolean().optional(),
  last_id: cursor,
});
const anthropicPage = openaiPage.extend({
  data: z.array(
    z.object({
      id,
      display_name: label,
      lifecycle: z.enum(["active", "deprecated", "retired"]).optional().catch(undefined),
    }),
  ),
});
const geminiPage = z.object({
  // An empty list is omitted from the response.
  models: z
    .array(
      z.object({
        name: id,
        displayName: label,
        supportedGenerationMethods: z.array(z.string()).optional().catch(undefined),
      }),
    )
    .default([]),
  nextPageToken: cursor,
});

type Page = { models: ModelInfo[]; next?: [string, string] };
const badCursor = () =>
  new ServiceError("The model list is incomplete. Refresh or enter a model ID manually.");

function readPage(kind: Provider["kind"], protocol: Protocol, json: unknown): Page {
  if (json && typeof json === "object" && "error" in json && json.error)
    throw new ServiceError("The service returned an error instead of a model list.");
  if (kind === "Ollama")
    return {
      models: ollamaPage
        .parse(json)
        .models.map((m) => ({ id: m.name, capability: "unknown", lifecycle: "unknown" })),
    };
  if (protocol === "gemini") {
    const page = geminiPage.parse(json);
    return {
      models: page.models.map((m) => ({
        id: m.name.replace(/^models\//, ""),
        name: m.displayName,
        capability: !m.supportedGenerationMethods
          ? "unknown"
          : m.supportedGenerationMethods.includes("generateContent")
            ? "text"
            : "unsupported",
        lifecycle: "unknown",
      })),
      next: page.nextPageToken ? ["pageToken", page.nextPageToken] : undefined,
    };
  }
  const page: z.infer<typeof anthropicPage> = (protocol === "anthropic" ? anthropicPage : openaiPage).parse(
    json,
  );
  if (page.has_more && !page.last_id) throw badCursor();
  return {
    models: page.data.map((m) => ({
      id: m.id,
      name: m.display_name,
      capability: "unknown",
      lifecycle: m.lifecycle ?? "unknown",
    })),
    next: page.has_more ? [protocol === "anthropic" ? "after_id" : "after", page.last_id!] : undefined,
  };
}

// Ollama's native API sits beside the OpenAI compatible /v1 prefix.
const ollamaRoot = (base: string) => base.replace(/\/v1$/, "");

const showPage = z.object({ capabilities: z.array(z.string()).min(1) });
// Server and model pairs confirmed unable to generate, for this process only. Holds no credentials.
const nonCompletion = new Set<string>();
const modelKey = (base: string, model: string) => ollamaRoot(base) + "\n" + model;

export type Capability = NonNullable<ModelInfo["capability"]>;

/**
 * Asks Ollama about one selected model. Anything uncertain, including an older server, is "unknown".
 * Only a caller abort rejects.
 */
export async function ollamaCapability(input: Provider, signal: AbortSignal): Promise<Capability> {
  const parsed = providerSchema.safeParse(input);
  if (!parsed.success || parsed.data.kind !== "Ollama") return "unknown";
  const provider = parsed.data;
  const combined = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  const key = modelKey(provider.base, provider.model);
  try {
    const response = await request(ollamaRoot(provider.base) + "/api/show", {
      method: "POST",
      signal: combined,
      headers: { "Content-Type": "application/json", ...authHeaders(provider) },
      body: JSON.stringify({ model: provider.model }),
    });
    const { capabilities } = showPage.parse(await readJSON(response, combined));
    if (capabilities.includes("completion")) {
      nonCompletion.delete(key);
      return "text";
    }
    nonCompletion.add(key);
    return "unsupported";
  } catch {
    signal.throwIfAborted();
    // The latest answer wins, so an older refusal does not outlive it.
    nonCompletion.delete(key);
    return "unknown";
  }
}

// Returns the complete list or throws. A partial list is never returned.
export async function discoverModels(
  input: Omit<Provider, "model">,
  signal: AbortSignal,
): Promise<ModelInfo[]> {
  const provider = providerSchema.omit({ model: true }).parse(input);
  const protocol = protocolOf(provider);
  const ollama = provider.kind === "Ollama";
  const headers = authHeaders(provider);
  const url = new URL(ollama ? ollamaRoot(provider.base) + "/api/tags" : provider.base + "/models");
  if (!ollama && protocol === "gemini") url.searchParams.set("pageSize", "1000");
  if (!ollama && protocol === "anthropic") {
    url.searchParams.set("limit", "1000");
    // Retired models are hidden by default. Request them so a saved ID can be reported as retired.
    if (provider.kind === "Claude")
      for (const stage of ["active", "deprecated", "retired"]) url.searchParams.append("lifecycle[]", stage);
  }
  const found = new Map<string, ModelInfo>();
  const seen = new Set<string>();
  for (;;) {
    const combined = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const response = await request(url.href, { headers, signal: combined });
    const json = await readJSON(response, combined);
    let page;
    try {
      page = readPage(provider.kind, protocol, json);
    } catch (e) {
      if (e instanceof ServiceError) throw e;
      throw new ServiceError("Invalid model list. Check the protocol and endpoint.");
    }
    for (const model of page.models) if (!found.has(model.id)) found.set(model.id, model);
    if (!page.next) return [...found.values()];
    const [name, value] = page.next;
    // The page cap stops a server that invents a new cursor forever.
    if (seen.has(value) || seen.size >= 100) throw badCursor();
    seen.add(value);
    url.searchParams.set(name, value);
  }
}

export async function listModels(kind: Provider["kind"], address: string, signal: AbortSignal) {
  const models = await discoverModels({ kind, base: normalizeURL(address) }, signal);
  return models.map((model) => model.id);
}

type Fragment = (value: string) => void;
export type Generate = (
  provider: Provider,
  messages: Message[],
  signal: AbortSignal,
  update: Fragment,
) => Promise<string>;

function nonEmpty(result: string) {
  if (!result.trim()) throw new ServiceError("The model returned no text. Check the model and retry.");
  return result;
}

// Require a terminal event. A clean socket close can still mean a truncated answer.
export async function readStream(
  body: ReadableStream<Uint8Array>,
  update: Fragment,
  protocol: Protocol = "chat",
) {
  let result = "";
  let done = false;
  let ok = false;
  const parser = createParser({
    maxBufferSize: 1024 * 1024,
    onError() {
      throw new ServiceError("Malformed stream. Check the service response.");
    },
    onEvent({ data }) {
      if (done) return;
      const step = streamStep(protocol, data);
      ok ||= !!step.ok;
      done = !!step.end;
      if (step.text) {
        result += step.text;
        update(result);
      }
    },
  });
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) break;
      parser.feed(decoder.decode(chunk.value, { stream: true }));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!ok)
    throw new ServiceError("The stream was interrupted. Retry to get a complete answer.", "interrupted");
  return nonEmpty(result);
}

// Which request variant each model accepted in this process.
const acceptedThinking = new Map<string, number>();

export const generate: Generate = async (input, messages, signal, update) => {
  const provider = providerSchema.parse(input);
  // shortcut: only models already checked in this process are stopped here, a preflight per request
  // is the upgrade if unchecked embedding models reach translation in practice.
  if (provider.kind === "Ollama" && nonCompletion.has(modelKey(provider.base, provider.model)))
    throw new ServiceError("This model cannot generate text. Choose another model.", "model");
  const protocol = protocolOf(provider);
  const streaming = provider.streaming !== false;
  const combined = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  const options = thinkingOptions(provider);
  const target = `${protocol} ${provider.thinking} ${modelKey(provider.base, provider.model)}`;
  const send = async (index: number): Promise<Response> => {
    try {
      const response = await request(generationURL(provider), {
        method: "POST",
        signal: combined,
        headers: {
          "Content-Type": "application/json",
          Accept: streaming ? "text/event-stream" : "application/json",
          ...authHeaders(provider),
        },
        body: JSON.stringify({ ...generationBody(provider, messages), ...options[index] }),
      });
      if (options.length > 1) acceptedThinking.set(target, index);
      return response;
    } catch (e) {
      // HTTP 400 comes before any output, so sending again cannot duplicate text.
      if (e instanceof ServiceError && e.status === 400 && index < options.length - 1) return send(index + 1);
      throw e;
    }
  };
  const response = await send(options.length > 1 ? (acceptedThinking.get(target) ?? 0) : 0);
  const eventStream = !!response.headers.get("content-type")?.includes("text/event-stream");
  if (eventStream !== streaming || !response.body) {
    await response.body?.cancel();
    throw new ServiceError(
      `Expected a ${streaming ? "streaming" : "complete"} response. Check the endpoint and streaming setting.`,
    );
  }
  if (!streaming) {
    const result = nonEmpty(completeText(protocol, await readJSON(response, combined)));
    combined.throwIfAborted();
    update(result);
    return result;
  }
  try {
    return await readStream(response.body, update, protocol);
  } catch (e) {
    if (e instanceof SyntaxError) throw new ServiceError("Malformed stream. Check the service response.");
    const message = "The stream was interrupted. Retry to get a complete answer.";
    throw transportError(e, combined, new ServiceError(message, "interrupted"));
  }
};

export function testConnection(provider: Provider, signal: AbortSignal) {
  return generate(provider, [{ role: "user", content: "Reply with OK." }], signal, () => {});
}
