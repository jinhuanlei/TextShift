// State and rules of the service editor, kept free of Raycast imports so they can be tested.
import {
  Connection,
  modelStatus,
  parseModelID,
  sameConnection,
  selectableModel,
  statusNote,
} from "./model-list";
import {
  generationURL,
  ollamaURL,
  Protocol,
  protocolOf,
  Provider,
  providerSchema,
  Thinking,
} from "./provider";
import type { Capability, ModelInfo } from "./service";

export type Kind = Provider["kind"];
export type TestState =
  { status: "untested" } | { status: "success" } | { status: "failed"; message: string };

export const protocolTitles: Record<Protocol, string> = {
  responses: "OpenAI Responses",
  chat: "OpenAI Chat Completions",
  anthropic: "Anthropic Messages",
  gemini: "Gemini Native",
};
const allProtocols = Object.keys(protocolTitles) as Protocol[];

type Preset = { title: string; base: string; protocols: Protocol[]; auth: "required" | "optional" };

export const presets: Record<Kind, Preset> = {
  OpenAI: {
    title: "OpenAI",
    base: "https://api.openai.com/v1",
    protocols: ["responses", "chat"],
    auth: "required",
  },
  Gemini: {
    title: "Google Gemini",
    base: "https://generativelanguage.googleapis.com/v1beta",
    protocols: ["gemini"],
    auth: "required",
  },
  Claude: {
    title: "Anthropic Claude",
    base: "https://api.anthropic.com/v1",
    protocols: ["anthropic"],
    auth: "required",
  },
  Ollama: { title: "Ollama", base: ollamaURL, protocols: ["chat"], auth: "optional" },
  Custom: { title: "Custom", base: "", protocols: allProtocols, auth: "optional" },
};

/** A stored protocol outside the preset list stays selectable. */
export function protocolChoices(kind: Kind, current: Protocol) {
  const { protocols } = presets[kind];
  return protocols.includes(current) ? protocols : [...protocols, current];
}

export type Draft = {
  kind: Kind;
  name: string;
  /** The name follows the provider until the user edits it. */
  named: boolean;
  base: string;
  protocol: Protocol;
  useKey: boolean;
  apiKey: string;
  /** The host the key was entered or confirmed for. The key is never sent anywhere else. */
  keyOrigin?: string;
  model: string;
  streaming: boolean;
  thinking: Thinking;
};

function origin(base: string) {
  try {
    const url = new URL(base.trim());
    return ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** `names` may include the edited service's own name, which is not a duplicate. */
export function duplicateName(name: string, names: string[], existing?: Provider) {
  if (existing?.name && sameName(name, existing.name)) return false;
  return names.some((other) => sameName(other, name));
}

function freeName(kind: Kind, names: string[]) {
  const { title } = presets[kind];
  let name = title;
  for (let n = 2; duplicateName(name, names); n++) name = `${title} ${n}`;
  return name;
}

function blank(kind: Kind, names: string[]): Draft {
  const { base, protocols, auth } = presets[kind];
  return {
    kind,
    name: freeName(kind, names),
    named: false,
    base,
    protocol: protocolOf({ kind, protocol: protocols.length === 1 ? protocols[0] : undefined }),
    useKey: auth === "required" || kind === "Custom",
    apiKey: "",
    model: "",
    streaming: true,
    thinking: "none",
  };
}

export function initialDraft(existing?: Provider, names: string[] = []): Draft {
  if (!existing) return blank("Ollama", names);
  const { kind, base, apiKey = "", model, name } = existing;
  return {
    kind,
    name: name ?? freeName(kind, names),
    named: !!name,
    base,
    protocol: protocolOf(existing),
    useKey: presets[kind].auth === "required" || !!apiKey,
    apiKey,
    keyOrigin: apiKey ? origin(base) : undefined,
    model,
    streaming: existing.streaming !== false,
    thinking: existing.thinking ?? "none",
  };
}

/** Another provider starts from its preset. The previous key and model never carry over. */
export function choosePreset(draft: Draft, kind: Kind, names: string[]): Draft {
  const next = blank(kind, names);
  const { streaming, thinking } = draft;
  return { ...next, streaming, thinking, ...(draft.named ? { name: draft.name, named: true } : {}) };
}

export function editKey(draft: Draft, apiKey: string): Draft {
  const host = origin(draft.base);
  // Editing part of a key must not approve the rest of it for a new host.
  const pending = !!draft.apiKey && draft.keyOrigin !== host;
  return { ...draft, apiKey, keyOrigin: !apiKey ? undefined : pending ? draft.keyOrigin : host };
}

export const confirmKey = (draft: Draft): Draft => ({ ...draft, keyOrigin: origin(draft.base) });

export function needsKeyConfirmation(draft: Draft) {
  const host = origin(draft.base);
  return draft.useKey && !!draft.apiKey && !!host && host !== draft.keyOrigin;
}

/** Why no request may be sent with this draft yet. Covers discovery, testing, and saving. */
export function connectionBlock(draft: Draft) {
  if (!origin(draft.base)) return "Enter a valid HTTP(S) base URL.";
  if (draft.useKey && !draft.apiKey.trim())
    return presets[draft.kind].auth === "required"
      ? "Enter the API key for this service."
      : "Enter an API key or set Authentication to None.";
  if (needsKeyConfirmation(draft)) return "The host changed. Confirm the API key for the new host.";
  return undefined;
}

export function connection(draft: Draft, existing?: Provider): Connection {
  const { kind, base, protocol, useKey, apiKey, streaming, thinking } = draft;
  return {
    kind,
    base,
    protocol,
    streaming,
    ...(kind === "Custom" ? {} : { thinking }),
    ...(useKey && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    ...(existing?.id ? { id: existing.id } : {}),
    ...(existing?.revision ? { revision: existing.revision } : {}),
  };
}

export function endpointPreview(draft: Draft) {
  try {
    const { kind, base, protocol, streaming } = draft;
    return generationURL({ kind, base, protocol, streaming, model: draft.model.trim() || "MODEL_ID" });
  } catch {
    return "Enter a valid base URL to see the request address.";
  }
}

export type Built = { provider: Provider; error?: undefined } | { provider?: undefined; error: string };

/** The provider to test or save. The name is checked separately, so that testing does not need it. */
export function buildProvider(draft: Draft, existing?: Provider, models?: ModelInfo[]): Built {
  const blocked = connectionBlock(draft);
  if (blocked) return { error: blocked };
  const id = parseModelID(draft.model);
  if (!id) return { error: "Select a model or enter an ID without spaces." };
  // Only a confirmed status blocks. An ID missing from the list stays usable.
  if (!selectableModel(id, models)) return { error: statusNote[modelStatus(id, models)]! };
  const parsed = providerSchema.safeParse({
    ...connection(draft, existing),
    model: draft.model,
    ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the service settings." };
  return { provider: parsed.data };
}

/** Adds a confirmed non-text result for the selected model to the discovered list. */
export function withUnsupported(models: ModelInfo[] | undefined, model: string, unsupported: boolean) {
  const id = parseModelID(model);
  if (!unsupported || !id) return models;
  const known = models?.find((item) => item.id === id);
  const marked: ModelInfo = { ...known, id, capability: "unsupported" };
  return known ? models!.map((item) => (item === known ? marked : item)) : [...(models ?? []), marked];
}

export const sameSelection = (a: Provider, b: Provider) => a.model === b.model && sameConnection(a, b);

/**
 * Remembers the capability of one selection, so typing, testing, and saving share a request.
 * Another selection aborts the previous one. "unknown" is not kept, so it can be asked again.
 */
export function createCapabilityCheck(run: (provider: Provider, signal: AbortSignal) => Promise<Capability>) {
  let entry: { provider: Provider; controller: AbortController; result?: Promise<Capability> } | undefined;
  function forget() {
    entry?.controller.abort();
    entry = undefined;
  }
  return {
    forget,
    check(provider: Provider): Promise<Capability> {
      if (entry && sameSelection(entry.provider, provider)) return entry.result!;
      forget();
      const next: NonNullable<typeof entry> = { provider, controller: new AbortController() };
      entry = next;
      next.result = run(provider, next.controller.signal).then((capability) => {
        if (capability === "unknown" && entry === next) entry = undefined;
        return capability;
      });
      return next.result;
    },
  };
}

export function nameError(draft: Draft, names: string[], existing?: Provider) {
  if (!draft.name.trim()) return "Enter a name for this service.";
  if (duplicateName(draft.name, names, existing))
    return "Another service already uses this name. Choose a different name to save.";
  return undefined;
}

/** One connection test at a time. Results that arrive after `cancel` are dropped. */
export function createTestRunner(run: (provider: Provider, signal: AbortSignal) => Promise<unknown>) {
  let current: AbortController | undefined;
  return {
    async start(provider: Provider, describe: (error: unknown) => string): Promise<TestState | undefined> {
      if (current) return undefined;
      const controller = new AbortController();
      current = controller;
      let result: TestState;
      try {
        await run(provider, controller.signal);
        result = { status: "success" };
      } catch (error) {
        result = { status: "failed", message: describe(error) };
      }
      if (current !== controller) return undefined;
      current = undefined;
      return result;
    },
    cancel() {
      current?.abort();
      current = undefined;
    },
  };
}
