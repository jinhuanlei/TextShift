import { createParser } from "eventsource-parser";
import { z } from "zod";
import { normalizeURL, Provider, providerSchema } from "./config";
import { Message } from "./prompts";

export class ServiceError extends Error {}
export function describeError(error: unknown) {
  if (error instanceof ServiceError) return error.message;
  if (error instanceof Error && error.name === "TimeoutError")
    return "The request timed out. Check the service and retry.";
  if (error instanceof SyntaxError)
    return "Invalid response. Check that the service supports Chat Completions.";
  return "Cannot reach the service. Check the address and make sure the server is running.";
}

async function request(url: string, options: RequestInit) {
  const response = await fetch(url, { ...options, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    const reason: Record<number, string> = {
      401: "Authentication required. Choose a service that works without an API key.",
      403: "Access denied. Check the server permissions.",
      404: "Endpoint or model not found. Check the URL and model ID.",
      429: "Rate limit reached. Retry later.",
    };
    throw new ServiceError(
      reason[response.status] ?? `Service returned HTTP ${response.status}. Check the server and retry.`,
    );
  }
  return response;
}

const ollamaList = z.object({ models: z.array(z.object({ name: z.string().trim().min(1) })) });
const customList = z.object({ data: z.array(z.object({ id: z.string().trim().min(1) })) });

export async function listModels(kind: Provider["kind"], address: string, signal: AbortSignal) {
  const base = normalizeURL(address);
  const url = kind === "Ollama" ? base.replace(/\/v1$/, "") + "/api/tags" : base + "/models";
  const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  const json = await response.json();
  const ids =
    kind === "Ollama"
      ? ollamaList.parse(json).models.map((m) => m.name)
      : customList.parse(json).data.map((m) => m.id);
  return [...new Set(ids)];
}

type Fragment = (value: string) => void;
export type Generate = (
  provider: Provider,
  messages: Message[],
  signal: AbortSignal,
  update: Fragment,
) => Promise<string>;

// Require a terminal event. A clean socket close can still mean a truncated answer.
export async function readStream(body: ReadableStream<Uint8Array>, update: Fragment) {
  let result = "";
  let done = false;
  let stopped = false;
  const parser = createParser({
    maxBufferSize: 1024 * 1024,
    onError() {
      throw new ServiceError("Malformed stream. Check the service response.");
    },
    onEvent({ data }) {
      if (done) return;
      if (data.trim() === "[DONE]") {
        done = true;
        return;
      }
      const event = JSON.parse(data);
      if (event?.error || !Array.isArray(event?.choices))
        throw new ServiceError("The service returned an invalid response.");
      const choice = event.choices[0];
      if (!choice) return;
      if (choice.finish_reason && choice.finish_reason !== "stop")
        throw new ServiceError("The response ended early. Try a shorter input or another model.");
      if (choice.finish_reason === "stop") stopped = true;
      const content = choice.delta?.content;
      if (typeof content === "string" && content.length) {
        result += content;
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
  if (!done && !stopped)
    throw new ServiceError("The stream was interrupted. Retry to get a complete answer.");
  if (!result.trim()) throw new ServiceError("The model returned no text. Check the model and retry.");
  return result;
}

export const generate: Generate = async (input, messages, signal, update) => {
  const provider = providerSchema.parse(input);
  const response = await request(provider.base + "/chat/completions", {
    method: "POST",
    signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({
      model: provider.model,
      messages,
      stream: true,
      // Keep short transformations responsive on local thinking models.
      ...(provider.kind === "Ollama" ? { reasoning_effort: "none" } : {}),
    }),
  });
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    await response.body?.cancel();
    throw new ServiceError("Expected a streaming Chat Completions response. Check the endpoint.");
  }
  return readStream(response.body, update);
};

export function testConnection(provider: Provider, signal: AbortSignal) {
  return generate(provider, [{ role: "user", content: "Reply with OK." }], signal, () => {});
}
