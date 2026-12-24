// Persisted multi-service state. Pure: no Raycast imports, and every mutation returns a new state.
// Messages thrown here are shown to the user, so they never quote stored values or credentials.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Command, loadSettings, normalizeURL, Provider, providerSchema, Settings } from "./config";
import { sameConnection } from "./model-list";
import { protocolOf, Protocol, Thinking } from "./provider";
import { Library, librarySchema } from "./presets";
import { ServiceError } from "./service";

type Kind = Provider["kind"];
export const requiresKey = (kind: Kind) => kind !== "Ollama" && kind !== "Custom";

const text = z.string().trim().min(1);
export const serviceFields = providerSchema.omit({ id: true, revision: true }).extend({
  name: text,
  protocol: providerSchema.shape.protocol.unwrap(),
  apiKey: text.regex(/^[\x21-\x7e]+$/).optional(),
  streaming: z.boolean(),
});
export const hasRequiredKey = (value: { kind: Kind; apiKey?: string }) =>
  !requiresKey(value.kind) || !!value.apiKey;
const serviceSchema = serviceFields
  .extend({ id: text, revision: text })
  .refine(hasRequiredKey, { path: ["apiKey"] });
export type Service = z.infer<typeof serviceSchema>;

export const preferencesSchema = z.object({
  autoLoad: z.boolean(),
  primary: text,
  secondary: text,
  autoCopy: z.boolean(),
  saveHistory: z.boolean(),
  historyLimit: z.number().int().positive(),
});
export type Preferences = z.infer<typeof preferencesSchema>;

export const commandRefSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit") }),
  // Without a model, the command follows the service's default model.
  z.object({ mode: z.literal("service"), serviceId: text, model: text.optional() }),
  z.object({ mode: z.literal("setup") }),
]);
export type CommandRef = z.infer<typeof commandRefSchema>;
const storedRef = commandRefSchema.catch({ mode: "setup" });

const testSchema = z.object({ status: z.enum(["success", "failed"]), error: z.string().optional() });
export type TestResult = z.infer<typeof testSchema>;

export const presetsSchema = z.object({ translate: librarySchema, polish: librarySchema });

export const stateSchema = z.object({
  version: z.literal(3),
  preferences: preferencesSchema,
  presets: presetsSchema,
  // Records are validated on use, so one damaged service stays stored and does not block the others.
  services: z.array(z.unknown()),
  global: text.nullable().catch(null),
  commands: z.object({ translate: storedRef, polish: storedRef }),
  tests: z.record(z.string(), z.record(z.string(), testSchema)).catch({}),
});
export type State = z.infer<typeof stateSchema>;

export type StateResult =
  { status: "new" } | { status: "ready"; state: State } | { status: "invalid" | "unavailable" };

// Version 1 and 2 data is upgraded in memory on every read, so the identity must be constant.
export const migratedId = "default";
const migratedRevision = "1";

export function fromSettings(settings: Settings): State {
  const { provider, failedTest, presets, autoLoad, primary, secondary, autoCopy, saveHistory, historyLimit } =
    settings;
  const kind = provider.kind;
  return {
    version: 3,
    preferences: { autoLoad, primary, secondary, autoCopy, saveHistory, historyLimit },
    presets,
    services: [
      {
        id: migratedId,
        revision: migratedRevision,
        name: kind,
        kind,
        base: provider.base,
        protocol: protocolOf(provider),
        ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
        streaming: provider.streaming ?? true,
        ...(provider.thinking ? { thinking: provider.thinking } : {}),
        model: provider.model,
      },
    ],
    global: migratedId,
    commands: { translate: { mode: "inherit" }, polish: { mode: "inherit" } },
    tests: failedTest ? { [migratedId]: { [provider.model]: { status: "failed", error: failedTest } } } : {},
  };
}

export async function loadState(read: () => Promise<unknown>): Promise<StateResult> {
  let raw: unknown;
  try {
    raw = await read();
  } catch {
    return { status: "unavailable" };
  }
  if (raw === undefined) return { status: "new" };
  try {
    const parsed = JSON.parse(raw as string);
    if (parsed?.version === 3) return { status: "ready", state: stateSchema.parse(parsed) };
  } catch {
    return { status: "invalid" };
  }
  const old = await loadSettings(async () => raw);
  return old.status === "ready" ? { status: "ready", state: fromSettings(old.settings) } : old;
}

const idOf = (record: unknown) => (record as { id?: unknown } | null)?.id;

const recordsOf = (state: State, id: unknown) => state.services.filter((record) => idOf(record) === id);

// An ambiguous id selects nothing.
export function findService(state: State, id: string) {
  const records = recordsOf(state, id);
  return records.length === 1 ? serviceSchema.safeParse(records[0]).data : undefined;
}

// Valid services, plus the ids and names of damaged records that need repair or deletion.
export function listServices(state: State) {
  const services: Service[] = [];
  const damaged: { id?: string; name?: string }[] = [];
  for (const record of state.services) {
    const parsed = serviceSchema.safeParse(record);
    if (parsed.success && recordsOf(state, parsed.data.id).length === 1) services.push(parsed.data);
    else {
      const { id, name } = (record ?? {}) as { id?: unknown; name?: unknown };
      damaged.push({
        ...(typeof id === "string" ? { id } : {}),
        ...(typeof name === "string" ? { name } : {}),
      });
    }
  }
  return { services, damaged };
}

export type Scope = "global" | Command;
export const commands: Command[] = ["translate", "polish"];

export type Resolution =
  | { status: "ready"; service: Service; provider: Service; source: "global" | "command" }
  | {
      status: "needs-setup";
      reason: "no-service" | "unassigned" | "missing" | "damaged";
      serviceId?: string;
    };

// Command choice, then global default. A broken choice never falls through to another service.
export function resolve(state: State, command?: Command): Resolution {
  const ref: CommandRef = command ? state.commands[command] : { mode: "inherit" };
  const id = ref.mode === "service" ? ref.serviceId : ref.mode === "inherit" ? state.global : null;
  if (!id) return { status: "needs-setup", reason: state.services.length ? "unassigned" : "no-service" };
  const service = findService(state, id);
  if (!service) {
    const reason = state.services.some((record) => idOf(record) === id) ? "damaged" : "missing";
    return { status: "needs-setup", reason, serviceId: id };
  }
  const model = (ref.mode === "service" && ref.model) || service.model;
  return {
    status: "ready",
    service,
    provider: { ...service, model },
    source: ref.mode === "service" ? "command" : "global",
  };
}

export function testStatus(state: State, provider: Provider): TestResult | undefined {
  return state.tests[provider.id ?? ""]?.[provider.model];
}

// The settings one window runs with.
export function windowSettings(state: State, provider: Provider): Settings {
  const test = testStatus(state, provider);
  return {
    version: 2,
    provider,
    ...(test?.status === "failed" ? { failedTest: test.error || "The connection test failed." } : {}),
    ...state.preferences,
    presets: state.presets,
  };
}

// A window stays bound to the service and connection it opened with, whatever the defaults become.
// The model is free: it can be changed within the same service. Connection fields are compared too,
// because legacy or hand-edited records can reuse an id and revision.
export function boundService(state: State, provider: Provider) {
  const service = provider.id ? findService(state, provider.id) : undefined;
  return service && service.revision === provider.revision && sameConnection(service, provider)
    ? service
    : undefined;
}

export function requireBound(state: State, provider: Provider) {
  const service = boundService(state, provider);
  if (!service) {
    throw new ServiceError("Service settings changed or could not be read. Reopen the command to continue.");
  }
  return service;
}

export type ServiceInput = {
  // Both come from the stored service when editing. Leave them out to add one.
  id?: string;
  revision?: string;
  name: string;
  kind: Kind;
  base: string;
  protocol?: Protocol;
  // The complete wanted value. Leave it out for no authentication.
  apiKey?: string;
  streaming?: boolean;
  thinking?: Thinking;
  model: string;
};
export type SaveOptions = {
  makeDefault?: boolean;
  // Required to send a stored key to a different host.
  confirmKeyForNewHost?: boolean;
  // The outcome of testing exactly these values.
  test?: TestResult;
};

const origin = (address: string) => new URL(normalizeURL(address)).origin;

export function needsKeyConfirmation(
  stored: { base: string; apiKey?: string },
  next: { base: string; apiKey?: string },
) {
  return (
    !!stored.apiKey && next.apiKey?.trim() === stored.apiKey && origin(stored.base) !== origin(next.base)
  );
}

function setTest(state: State, service: Service, model: string, result?: TestResult): State {
  const models = { ...state.tests[service.id] };
  if (result) {
    const error =
      service.apiKey && result.error ? result.error.replaceAll(service.apiKey, "***") : result.error;
    models[model] = { status: result.status, ...(error ? { error } : {}) };
  } else delete models[model];
  return { ...state, tests: { ...state.tests, [service.id]: models } };
}

export function saveService(state: State, input: ServiceInput, options: SaveOptions = {}) {
  if (input.id && recordsOf(state, input.id).length > 1) {
    throw new ServiceError("Several services share this ID. Delete them and add the service again.");
  }
  const existing = input.id ? findService(state, input.id) : undefined;
  // A damaged record with this id can be overwritten by a complete one.
  const damaged = !existing && !!input.id && state.services.some((record) => idOf(record) === input.id);
  if (input.id && !damaged && (!existing || existing.revision !== input.revision)) {
    throw new ServiceError("This service changed or was deleted. Reopen it and try again.");
  }
  const parsed = serviceFields.safeParse({
    ...input,
    apiKey: input.apiKey?.trim() || undefined,
    protocol: protocolOf(input),
    streaming: input.streaming ?? true,
  });
  if (!parsed.success) {
    throw new ServiceError(`Check these service fields: ${parsed.error.issues.map((i) => i.path[0])}.`);
  }
  const fields = parsed.data;
  if (!hasRequiredKey(fields)) throw new ServiceError("Enter the API key for this service.");
  const name = fields.name.toLowerCase();
  if (listServices(state).services.some((s) => s.id !== input.id && s.name.toLowerCase() === name)) {
    throw new ServiceError("Another service already has this name.");
  }
  if (existing && !options.confirmKeyForNewHost && needsKeyConfirmation(existing, fields)) {
    throw new ServiceError("The host changed. Confirm that the stored API key may be sent to it.");
  }
  const reconnect =
    !existing || (["kind", "base", "protocol", "apiKey"] as const).some((k) => existing[k] !== fields[k]);
  const service: Service = {
    ...fields,
    id: input.id ?? randomUUID(),
    revision: reconnect ? randomUUID() : existing.revision,
  };
  if (!fields.apiKey) delete service.apiKey;
  if (!fields.thinking) delete service.thinking;
  const first = !state.services.length;
  let next: State = {
    ...state,
    services:
      existing || damaged
        ? state.services.map((record) => (idOf(record) === service.id ? service : record))
        : [...state.services, service],
    global: options.makeDefault || first ? service.id : state.global,
  };
  if (reconnect || existing.streaming !== service.streaming || thinkingChanged(existing, service)) {
    next = { ...next, tests: { ...next.tests, [service.id]: {} } };
  }
  if (options.test) next = setTest(next, service, service.model, options.test);
  return { state: next, service };
}

const thinkingChanged = (a: { thinking?: Thinking }, b: { thinking?: Thinking }) =>
  (a.thinking ?? "none") !== (b.thinking ?? "none");

// Late results for an edited connection, response mode, or thinking setting are dropped.
export function recordTest(state: State, tested: Provider, result?: TestResult) {
  const service = boundService(state, tested);
  if (!service || (tested.streaming ?? true) !== service.streaming || thinkingChanged(tested, service))
    return state;
  return setTest(state, service, tested.model, result);
}

export function setGlobalService(state: State, serviceId: string | null): State {
  if (serviceId !== null && !findService(state, serviceId)) throw new ServiceError("Choose a valid service.");
  return { ...state, global: serviceId };
}

export function setCommandRef(state: State, command: Command, input: CommandRef): State {
  const ref = commandRefSchema.safeParse(input).data;
  if (!ref || (ref.mode === "service" && !findService(state, ref.serviceId))) {
    throw new ServiceError("Choose a valid service and model.");
  }
  return { ...state, commands: { ...state.commands, [command]: ref } };
}

// Scopes that still point at the window's service, so a model default can be saved there.
export function modelScopes(state: State, provider: Provider): Scope[] {
  if (!boundService(state, provider)) return [];
  const uses = (command: Command) => {
    const resolved = resolve(state, command);
    return resolved.status === "ready" && resolved.service.id === provider.id;
  };
  return [...commands.filter(uses), ...(state.global === provider.id ? (["global"] as const) : [])];
}

// "global" changes the service's default model. A command scope pins both service and model,
// so an inheriting command stops following later changes of the global service.
export function saveModelDefault(state: State, scope: Scope, provider: Provider, model: string): State {
  const service = requireBound(state, provider);
  if (!model.trim()) throw new ServiceError("Enter a model ID.");
  if (!modelScopes(state, provider).includes(scope)) {
    throw new ServiceError("This default now uses another service. Change it in TextShift Settings.");
  }
  if (scope !== "global") {
    return setCommandRef(state, scope, { mode: "service", serviceId: service.id, model });
  }
  return {
    ...state,
    services: state.services.map((record) =>
      idOf(record) === service.id ? { ...service, model: model.trim() } : record,
    ),
  };
}

export function updatePreferences(state: State, change: Partial<Preferences>): State {
  const parsed = preferencesSchema.safeParse({ ...state.preferences, ...change });
  if (!parsed.success) throw new ServiceError("Check the preference values.");
  return { ...state, preferences: parsed.data };
}

export function updatePresets(state: State, command: Command, change: (library: Library) => Library): State {
  const library = librarySchema.parse(change(state.presets[command]));
  return { ...state, presets: { ...state.presets, [command]: library } };
}

export type DeleteChoice = { action: "clear" } | { action: "replace"; serviceId: string; model?: string };
type Target = { serviceId: string; name: string; model: string } | null;
export type Impact = {
  serviceId: string;
  revision?: string;
  choice: DeleteChoice;
  // Digest of the stored records involved, so that a changed credential invalidates the preview.
  fingerprint: string;
  scopes: { scope: Scope; via: "direct" | "inherited"; before: Target; after: Target }[];
};

function target(state: State, scope: Scope): Target {
  const resolved = resolve(state, scope === "global" ? undefined : scope);
  if (resolved.status !== "ready") return null;
  const { id, name, model } = resolved.provider;
  return { serviceId: id, name, model };
}

function removeService(state: State, id: string, choice: DeleteChoice): State {
  if (!state.services.some((record) => idOf(record) === id)) {
    throw new ServiceError("This service no longer exists.");
  }
  const tests = { ...state.tests };
  delete tests[id];
  let next: State = { ...state, tests, services: state.services.filter((record) => idOf(record) !== id) };
  const replacement = choice.action === "replace" ? findService(next, choice.serviceId) : undefined;
  if (choice.action === "replace" && !replacement) {
    throw new ServiceError("Choose a valid replacement service.");
  }
  const model = choice.action === "replace" ? choice.model?.trim() : undefined;
  if (state.global === id) {
    next.global = replacement?.id ?? null;
    if (replacement && model) {
      next.services = next.services.map((r) => (idOf(r) === replacement.id ? { ...replacement, model } : r));
    }
  }
  for (const command of commands) {
    const ref = state.commands[command];
    const direct = ref.mode === "service" && ref.serviceId === id;
    const inherited = ref.mode === "inherit" && state.global === id;
    if (!direct && !inherited) continue;
    // Cleared scopes wait for an explicit choice. Inheriting ones follow a replaced global default.
    if (!replacement) next = setCommandRef(next, command, { mode: "setup" });
    else if (direct) {
      next = setCommandRef(next, command, {
        mode: "service",
        serviceId: replacement.id,
        ...(model ? { model } : {}),
      });
    }
  }
  return next;
}

export function deletionImpact(state: State, serviceId: string, choice: DeleteChoice): Impact {
  const next = removeService(state, serviceId, choice);
  const scopes: Impact["scopes"] = [];
  for (const scope of ["global", ...commands] as const) {
    const ref = scope === "global" ? undefined : state.commands[scope];
    const direct = scope === "global" ? state.global === serviceId : ref?.mode === "service";
    const usedId = ref?.mode === "service" ? ref.serviceId : ref?.mode === "setup" ? null : state.global;
    const before = target(state, scope);
    const after = target(next, scope);
    // A scope on the replacement is affected too when the replacement's default model changes.
    if (usedId !== serviceId && JSON.stringify(before) === JSON.stringify(after)) continue;
    scopes.push({ scope, via: direct ? "direct" : "inherited", before, after });
  }
  const involved = [serviceId, ...(choice.action === "replace" ? [choice.serviceId] : [])];
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(involved.map((id) => recordsOf(state, id))))
    .digest("hex");
  return { serviceId, revision: findService(state, serviceId)?.revision, choice, fingerprint, scopes };
}

// Applies only what was previewed. Anything that changed since then needs a new preview.
export function deleteService(state: State, impact: Impact): State {
  const now = deletionImpact(state, impact.serviceId, impact.choice);
  if (JSON.stringify(now) !== JSON.stringify(impact)) {
    throw new ServiceError("Settings changed since the preview. Review the deletion again.");
  }
  return removeService(state, impact.serviceId, impact.choice);
}
