import { Protocol, Provider, protocolOf } from "./provider";
import type { Message } from "./prompts";

export type ErrorCategory =
  | "config"
  | "auth"
  | "permission"
  | "model"
  | "rate_limit"
  | "timeout"
  | "network"
  | "server"
  | "interrupted"
  | "response";

// Messages are shown to users. Never include server bodies or credentials in them.
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly category: ErrorCategory = "response",
    readonly status?: number,
  ) {
    super(message);
  }
}

export function authHeaders(provider: Omit<Provider, "model">): Record<string, string> {
  const key = provider.apiKey;
  if (!key && provider.kind !== "Ollama" && provider.kind !== "Custom")
    throw new ServiceError("Authentication required. Add an API key for this service.", "auth");
  switch (protocolOf(provider)) {
    case "anthropic":
      return { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) };
    case "gemini":
      return key ? { "x-goog-api-key": key } : {};
    default:
      return key ? { Authorization: "Bearer " + key } : {};
  }
}

// Extra request fields for the chosen thinking effort, best first. Models reject different ones,
// so the caller moves to the next after HTTP 400 and ends with none.
export function thinkingOptions(provider: Provider): object[] {
  const effort = provider.thinking ?? "none";
  if (provider.kind === "Custom" || effort === "default") return [{}];
  // "none" means off, or as low as the model allows.
  const off = effort === "none";
  const steps = <T>(lowest: T) => (off ? [lowest, "low"] : [effort]);
  switch (protocolOf(provider)) {
    case "chat":
      return [...steps("none").map((reasoning_effort) => ({ reasoning_effort })), {}];
    case "responses":
      return [...steps("none").map((value) => ({ reasoning: { effort: value } })), {}];
    case "gemini":
      return [
        ...steps("minimal").map((thinkingLevel) => ({
          generationConfig: { thinkingConfig: { thinkingLevel } },
        })),
        {},
      ];
    case "anthropic": {
      const output_config = { effort: off ? "low" : effort };
      const first = off
        ? { thinking: { type: "disabled" } }
        : { thinking: { type: "adaptive" }, output_config };
      return [first, { output_config }, {}];
    }
  }
}

export function generationBody(provider: Provider, messages: Message[]) {
  const stream = provider.streaming !== false;
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const input = messages.filter((m) => m.role !== "system");
  switch (protocolOf(provider)) {
    case "chat":
      return { model: provider.model, messages, stream };
    case "responses":
      return {
        model: provider.model,
        ...(system ? { instructions: system } : {}),
        input,
        stream,
        store: false,
      };
    case "anthropic":
      return {
        model: provider.model,
        // shortcut: the smallest output limit among current Claude models (Haiku 4.5, Opus 4.5).
        // Make it configurable if a compatible server rejects it.
        max_tokens: 64000,
        ...(system ? { system } : {}),
        messages: input,
        stream,
      };
    case "gemini":
      return {
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: input.map((m) => ({ role: "user", parts: [{ text: m.content }] })),
      };
  }
}

// `ok` records a successful finish reason. `end` marks the last event worth reading.
export type Step = { text?: string; ok?: boolean; end?: boolean };

const failed = () => new ServiceError("The service returned an error. Check the model and retry.");
const invalid = () => new ServiceError("The service returned an invalid response.");
const early = () => new ServiceError("The response ended early. Try a shorter input or another model.");
const refused = () => new ServiceError("The model declined this request. Change the input or model.");

// Server payloads are untrusted. Every access below is optional and type checked.
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const list = (value: Json): Json[] => (Array.isArray(value) ? value : []);
const join = (parts: Json[]) =>
  parts.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");

function geminiStep(event: Json): Step {
  if (event.promptFeedback?.blockReason) throw refused();
  const candidate = event.candidates?.[0];
  const reason = candidate?.finishReason;
  if (reason && reason !== "STOP") throw early();
  return { text: join(list(candidate?.content?.parts).filter((p) => !p?.thought)), ok: reason === "STOP" };
}

function anthropicFinish(reason: Json) {
  if (reason === "refusal") throw refused();
  if (reason !== "end_turn" && reason !== "stop_sequence") throw early();
}

function responsesText(response: Json) {
  if (response?.status !== "completed") throw early();
  const content = list(response.output)
    .filter((item) => item?.type === "message")
    .flatMap((item) => list(item.content));
  if (content.some((part) => part?.type === "refusal")) throw refused();
  return join(content.filter((part) => part?.type === "output_text"));
}

export function streamStep(protocol: Protocol, data: string): Step {
  if (protocol === "chat" && data.trim() === "[DONE]") return { ok: true, end: true };
  const event: Json = JSON.parse(data);
  if (!event || typeof event !== "object") throw invalid();
  if (event.error || event.type === "error") throw failed();
  switch (protocol) {
    case "chat": {
      if (!Array.isArray(event.choices)) throw invalid();
      const choice = event.choices[0];
      if (choice?.finish_reason && choice.finish_reason !== "stop") throw early();
      const content = choice?.delta?.content;
      return { text: typeof content === "string" ? content : "", ok: choice?.finish_reason === "stop" };
    }
    case "responses":
      if (typeof event.type !== "string") throw invalid();
      if (event.type.startsWith("response.refusal")) throw refused();
      if (event.type === "response.failed") throw failed();
      if (event.type === "response.incomplete") throw early();
      if (event.type === "response.completed") return { ok: true, end: true };
      return event.type === "response.output_text.delta" && typeof event.delta === "string"
        ? { text: event.delta }
        : {};
    case "anthropic":
      if (typeof event.type !== "string") throw invalid();
      if (event.type === "message_delta" && event.delta?.stop_reason) {
        anthropicFinish(event.delta.stop_reason);
      }
      // Success needs the terminal event. A bad stop reason has already thrown above.
      if (event.type === "message_stop") return { ok: true, end: true };
      return event.type === "content_block_delta" && event.delta?.type === "text_delta"
        ? { text: join([event.delta]) }
        : {};
    case "gemini":
      return geminiStep(event);
  }
}

export function completeText(protocol: Protocol, body: Json): string {
  if (!body || typeof body !== "object") throw invalid();
  if (body.error || body.type === "error") throw failed();
  switch (protocol) {
    case "chat": {
      const choice = body.choices?.[0];
      if (!choice) throw invalid();
      if (choice.message?.refusal) throw refused();
      if (choice.finish_reason !== "stop") throw early();
      return typeof choice.message?.content === "string" ? choice.message.content : "";
    }
    case "responses":
      return responsesText(body);
    case "anthropic":
      anthropicFinish(body.stop_reason);
      return join(list(body.content).filter((part) => part?.type === "text"));
    case "gemini": {
      const step = geminiStep(body);
      if (!step.ok) throw early();
      return step.text ?? "";
    }
  }
}
