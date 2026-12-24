// How an open window relates to the stored configuration. Pure, so it can be tested without Raycast.
import { boundService, modelScopes, Scope, State, StateResult, windowSettings } from "./accounts";
import type { Command, Settings } from "./config";

export const changedMessage =
  "Service settings changed or could not be read. Reopen the command to continue.";

export type WindowCheck =
  { status: "changed" } | { status: "unavailable" } | { status: "bound"; settings: Settings };

// Refreshes preferences and presets while keeping the window's service and model.
export function checkWindow(saved: StateResult, current: Settings): WindowCheck {
  if (saved.status === "unavailable") return { status: "unavailable" };
  const service = saved.status === "ready" ? boundService(saved.state, current.provider) : undefined;
  if (saved.status !== "ready" || !service) return { status: "changed" };
  return {
    status: "bound",
    settings: windowSettings(saved.state, { ...service, model: current.provider.model }),
  };
}

// A window offers only its own command and the global default, never the other command.
export function saveScopes(state: State, provider: Settings["provider"], command: Command): Scope[] {
  return modelScopes(state, provider).filter((scope) => scope === command || scope === "global");
}
