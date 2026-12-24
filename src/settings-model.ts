// Pure decisions behind the Settings views. No Raycast imports.
import { isDeepStrictEqual } from "node:util";
import {
  boundService,
  findService,
  Impact,
  resolve,
  ServiceInput,
  State,
  TestResult,
  windowSettings,
} from "./accounts";
import type { Command, Provider, Settings } from "./config";

export type FormTest = { status: "untested" } | { status: "success" } | { status: "failed"; message: string };

export const reopenMessage = "Service settings changed. Reopen the command to continue.";

export function testResult(test: FormTest): TestResult | undefined {
  if (test.status === "untested") return undefined;
  return test.status === "failed" ? { status: "failed", error: test.message } : { status: "success" };
}

export function formTest(state: State, id: string, model: string): FormTest {
  const stored = state.tests[id]?.[model];
  if (!stored) return { status: "untested" };
  return stored.status === "failed"
    ? { status: "failed", message: stored.error || "The connection test failed." }
    : { status: "success" };
}

// Identity comes from the record the form opened with, never from the form or a fresh read, so a
// stale edit is rejected instead of overwriting a newer one.
export function serviceInput(provider: Provider, opened?: { id?: string; revision?: string }): ServiceInput {
  const { kind, base, protocol, apiKey, streaming, thinking, model, name } = provider;
  return {
    ...(opened?.id ? { id: opened.id, revision: opened.revision } : {}),
    name: name ?? kind,
    kind,
    base,
    protocol,
    apiKey,
    streaming,
    thinking,
    model,
  };
}

// What an open window gets back when Settings closes. It keeps its own service and model, whatever
// the defaults became.
export function windowOutcome(
  state: State,
  existing: Settings,
): { status: "unchanged" } | { status: "changed"; settings: Settings } | { status: "lost" } {
  const bound = boundService(state, existing.provider);
  if (!bound) return { status: "lost" };
  const settings = windowSettings(state, { ...bound, model: existing.provider.model });
  // Through JSON, so absent and undefined fields compare equal.
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
  return isDeepStrictEqual(plain(settings), plain(existing))
    ? { status: "unchanged" }
    : { status: "changed", settings };
}

const scopeNames = { global: "Global default", translate: "Translate", polish: "Polish" };

export function impactLines(
  state: State,
  impact: Impact,
  window?: { command: Command; settings: Settings; wasRunning?: boolean },
) {
  const lines = impact.scopes.map(({ scope, via, before, after }) => {
    const use = (target: typeof before) => (target ? `${target.name} · ${target.model}` : "Needs setup");
    const how = scope === "global" ? "" : via === "direct" ? " (assigned)" : " (inherited)";
    return `${scopeNames[scope]}${how}: ${use(before)} → ${use(after)}`;
  });
  if (!lines.length) lines.push("No default or command uses this service.");
  const { choice } = impact;
  if (choice.action === "replace" && choice.model && state.global === impact.serviceId) {
    const name = findService(state, choice.serviceId)?.name ?? "the replacement";
    lines.push(`Also changes the default model of ${name} to ${choice.model}, for everything that uses it.`);
  }
  if (window?.settings.provider.id === impact.serviceId) {
    const { model } = window.settings.provider;
    lines.push(
      "This window uses this service. It keeps its text, stops sending, and never moves to a replacement.",
    );
    const stored = resolve(state, window.command);
    const saved =
      stored.status === "ready" && stored.service.id === impact.serviceId
        ? stored.provider.model
        : findService(state, impact.serviceId)?.model;
    if (model !== saved) {
      lines.push(`This window's model choice (${model}) is discarded.`);
    }
    if (window.wasRunning) lines.push("The request that was running in this window has been stopped.");
  } else if (window) lines.push("This window uses another service and is not affected.");
  lines.push("Requests in progress on this service are stopped. Its API key and model cache are removed.");
  return lines;
}
