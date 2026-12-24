import { normalizeURL, protocolOf, Provider } from "./provider";
import type { ModelInfo } from "./service";

export type Connection = Omit<Provider, "model">;

export type ModelStatus = "listed" | "unverified" | "deprecated" | "retired" | "unsupported";

/** Pass the last complete list, or undefined when no list has ever loaded. A missing ID stays usable. */
export function modelStatus(id: string, models: ModelInfo[] | undefined): ModelStatus {
  const model = models?.find((item) => item.id === id);
  if (!model) return models ? "unverified" : "listed";
  if (model.lifecycle === "retired") return "retired";
  if (model.capability === "unsupported") return "unsupported";
  return model.lifecycle === "deprecated" ? "deprecated" : "listed";
}

export const statusNote: Record<ModelStatus, string | undefined> = {
  listed: undefined,
  unverified: "Needs verification: not in the latest model list. You can still test or use it.",
  deprecated: "Deprecated: this model is scheduled for retirement.",
  retired: "Retired: choose another model.",
  unsupported: "Not a text generation model.",
};

/** Known retired and non-text models cannot be used or saved. Unknown and missing IDs can. */
export function selectableModel(id: string, models: ModelInfo[] | undefined) {
  const status = modelStatus(id, models);
  return status !== "retired" && status !== "unsupported";
}

export type ModelChoice = { id: string; name?: string; status: ModelStatus };

export type Priorities = { selected?: string; defaultModel?: string; recent?: string[] };

/** Default first, then recent successes, then text capable and active models. The selected ID always stays. */
export function visibleModels(models: ModelInfo[] | undefined, priorities: Priorities): ModelChoice[] {
  const { selected, defaultModel, recent = [] } = priorities;
  const rank = (model: ModelInfo) => {
    if (model.id === defaultModel) return 0;
    const used = recent.indexOf(model.id);
    if (used >= 0) return 1 + used;
    return 1 + recent.length + (model.lifecycle === "deprecated" ? 2 : model.capability === "text" ? 0 : 1);
  };
  const usable = (models ?? []).filter(
    (model) => model.id === selected || (model.lifecycle !== "retired" && model.capability !== "unsupported"),
  );
  if (selected && !usable.some((model) => model.id === selected)) usable.unshift({ id: selected });
  return usable
    .sort((a, b) => rank(a) - rank(b))
    .map(({ id, name }) => ({ id, name, status: modelStatus(id, models) }));
}

export function matchesModel(model: { id: string; name?: string }, query: string) {
  const needle = query.trim().toLowerCase();
  return model.id.toLowerCase().includes(needle) || !!model.name?.toLowerCase().includes(needle);
}

/** Keeps `/`, `:` and version suffixes exactly as typed. */
export function parseModelID(value: string) {
  const id = value.trim();
  return id && !/\s/.test(id) ? id : undefined;
}

/** What a request depends on, with equivalent spellings folded together. Contains the key. */
export function connectionParts(connection: Connection) {
  let base = connection.base.trim();
  try {
    base = normalizeURL(base);
  } catch {
    // An invalid address is compared as typed. Discovery is blocked for it anyway.
  }
  return [connection.kind, base, protocolOf(connection), connection.apiKey?.trim() ?? ""];
}

export function sameConnection(a: Connection, b: Connection) {
  const other = connectionParts(b);
  return connectionParts(a).every((part, index) => part === other[index]);
}

/**
 * Explains why discovery must not send a request yet. `keyBase` is the base URL for which the user
 * entered or confirmed the current key. A saved service supplies it for its own unchanged key.
 */
export function discoveryBlock(draft: Connection, saved?: Connection, keyBase?: string) {
  const origin = (value: string | undefined) => {
    try {
      return new URL(normalizeURL(value ?? "")).origin;
    } catch {
      return undefined;
    }
  };
  const target = origin(draft.base);
  if (!target) return "Enter a valid HTTP(S) base URL to load models.";
  const key = draft.apiKey?.trim();
  if (!key)
    return ["OpenAI", "Gemini", "Claude"].includes(draft.kind)
      ? "Enter an API key to load models."
      : undefined;
  // Never send a key to a host it was not entered or confirmed for.
  const trusted = keyBase ?? (saved?.apiKey?.trim() === key ? saved.base : undefined);
  return origin(trusted) === target ? undefined : "Confirm the API key for this host before loading models.";
}
