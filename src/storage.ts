// Raycast persistence: the whole configuration is one value in encrypted LocalStorage.
import { environment, LocalStorage } from "@raycast/api";
import {
  boundService,
  deleteService as removeService,
  fromSettings,
  Impact,
  listServices,
  loadState,
  Preferences,
  recordTest,
  requireBound,
  resolve,
  saveModelDefault,
  saveService as putService,
  SaveOptions,
  Scope,
  ServiceInput,
  setCommandRef,
  setGlobalService,
  State,
  TestResult,
  updatePreferences,
  updatePresets,
  windowSettings,
  CommandRef,
} from "./accounts";
import { parseBackup, restoreState, serializeBackup } from "./backup";
import { Command, LoadResult, Provider, Settings, settingsSchema } from "./config";
import { cachedModelStatus, clearModelCache } from "./model-cache";
import { Library } from "./presets";
import { Generate, generate, ServiceError } from "./service";
import { withSettingsLock } from "./settings-lock";

const key = "textshift.settings";
const unreadable = "Could not read saved settings. Nothing was changed. Try again.";

export function readState() {
  return loadState(() => LocalStorage.getItem(key));
}

async function ready() {
  const saved = await readState();
  if (saved.status !== "ready") throw new ServiceError(unreadable);
  return saved.state;
}

// Requests in this command runtime, so a settings change can stop the ones it invalidates.
const active = new Set<{ provider: Provider; controller: AbortController }>();

// Writes run one at a time and re-read first. The queue orders this runtime and the file lock
// orders it against the other command's runtime.
let pending: Promise<unknown> = Promise.resolve();
function commit<T>(build: () => Promise<{ state: State; value: T }>) {
  const write = async () => {
    const { state, value } = await build();
    await LocalStorage.setItem(key, JSON.stringify(state));
    for (const request of active) {
      if (!boundService(state, request.provider)) request.controller.abort();
    }
    return value;
  };
  const next = pending.then(() => {
    // Raycast always provides supportPath. Only offline test stubs omit it.
    const directory = environment?.supportPath;
    return directory ? withSettingsLock(directory, write) : write();
  });
  pending = next.catch(() => {});
  return next;
}

function change(edit: (state: State) => State) {
  return commit(async () => {
    const state = edit(await ready());
    return { state, value: state };
  });
}

export type OpenResult =
  | { status: "new" | "invalid" | "unavailable" }
  | { status: "needs-setup"; reason: "no-service" | "unassigned" | "missing" | "damaged"; state: State }
  | { status: "ready"; settings: Settings; state: State };

// What a command window starts with. The provider stays bound to this service until it closes.
export async function openCommand(command?: Command): Promise<OpenResult> {
  const saved = await readState();
  if (saved.status !== "ready") return saved;
  const { state } = saved;
  const resolved = resolve(state, command);
  if (resolved.status !== "ready") return { status: "needs-setup", reason: resolved.reason, state };
  return { status: "ready", settings: windowSettings(state, resolved.provider), state };
}

// Compatibility form of openCommand. No services means setup; any other gap needs repair.
export async function readSettings(command?: Command): Promise<LoadResult> {
  const opened = await openCommand(command);
  if (opened.status === "ready") return { status: "ready", settings: opened.settings };
  if (opened.status !== "needs-setup") return { status: opened.status };
  return { status: opened.reason === "no-service" ? "new" : "invalid" };
}

export async function readPreferences(): Promise<Preferences> {
  return (await ready()).preferences;
}

export function sameProvider(a: Provider, b: Provider) {
  return (
    a.id === b.id &&
    a.revision === b.revision &&
    a.kind === b.kind &&
    a.base === b.base &&
    a.model === b.model
  );
}

// First-run setup, or with `previous` an edit of that window's service and the preferences.
// Presets are always kept from storage. Invalid data is only replaced by importing a backup.
export function saveSettings(input: Settings, previous?: Provider) {
  return commit(async () => {
    const settings = settingsSchema.parse(input);
    const { autoLoad, primary, secondary, autoCopy, saveHistory, historyLimit } = settings;
    const preferences = { autoLoad, primary, secondary, autoCopy, saveHistory, historyLimit };
    const saved = await readState();
    let state: State;
    if (saved.status === "ready") state = saved.state;
    else if (saved.status === "new" && !previous)
      state = { ...fromSettings(settings), services: [], global: null };
    else throw new ServiceError(unreadable);
    const old = previous ? requireBound(state, previous) : undefined;
    if (!old && listServices(state).services.length) {
      throw new ServiceError(
        "Service settings changed or could not be read. Reopen the command to continue.",
      );
    }
    const { kind, base, model, protocol, apiKey, streaming, thinking, name } = settings.provider;
    const sameHost = old && old.kind === kind && new URL(old.base).origin === new URL(base).origin;
    const result = putService(state, {
      ...(old ? { id: old.id, revision: old.revision } : {}),
      name: name ?? old?.name ?? kind,
      kind,
      base,
      model,
      protocol: protocol ?? (old?.kind === kind ? old.protocol : undefined),
      // The stored key never follows the service to another host unless the caller supplies it.
      apiKey: apiKey ?? (sameHost ? old.apiKey : undefined),
      streaming: streaming ?? old?.streaming,
      thinking: thinking ?? old?.thinking,
    });
    let next = updatePreferences(result.state, preferences);
    next = recordTest(
      next,
      result.service,
      settings.failedTest ? { status: "failed", error: settings.failedTest } : undefined,
    );
    return { state: next, value: windowSettings(next, result.service) };
  });
}

export function saveService(input: ServiceInput, options?: SaveOptions) {
  return commit(async () => {
    const saved = await readState();
    if (saved.status !== "ready") {
      throw new ServiceError(saved.status === "new" ? "Complete first-run setup first." : unreadable);
    }
    const { state, service } = putService(saved.state, input, options);
    return { state, value: service };
  });
}

// First run through the multi-service form: default preferences and presets, plus this service.
export function saveFirstService(
  input: ServiceInput,
  initial: Omit<Settings, "provider">,
  options?: SaveOptions,
) {
  return commit(async () => {
    const saved = await readState();
    if (saved.status !== "new") throw new ServiceError(unreadable);
    const { autoLoad, primary, secondary, autoCopy, saveHistory, historyLimit, presets } = initial;
    const empty: State = {
      version: 3,
      preferences: { autoLoad, primary, secondary, autoCopy, saveHistory, historyLimit },
      presets,
      services: [],
      global: null,
      commands: { translate: { mode: "inherit" }, polish: { mode: "inherit" } },
      tests: {},
    };
    const { state, service } = putService(empty, input, options);
    return { state, value: service };
  });
}

// Best effort: a stale cache entry holds no key, and a failed removal can be retried.
async function clearCache(id: string) {
  try {
    await clearModelCache(id);
    return true;
  } catch {
    return false;
  }
}

// `impact` comes from deletionImpact and carries the replacement or clear choice.
export async function deleteService(impact: Impact) {
  const state = await change((current) => removeService(current, impact));
  return { state, cacheCleared: await clearCache(impact.serviceId) };
}

export const setDefaultService = (serviceId: string | null) =>
  change((state) => setGlobalService(state, serviceId));

export const setCommandService = (command: Command, ref: CommandRef) =>
  change((state) => setCommandRef(state, command, ref));

export const setModelDefault = (scope: Scope, provider: Provider, model: string) =>
  change((state) => saveModelDefault(state, scope, provider, model));

export const savePreferences = (preferences: Partial<Preferences>) =>
  change((state) => updatePreferences(state, preferences));

export const saveTestResult = (tested: Provider, result: TestResult) =>
  change((state) => recordTest(state, tested, result));

// Called after a successful generation of a configuration that had failed its test.
export async function clearFailedTest(provider: Provider) {
  const state = await change((current) => {
    requireBound(current, provider);
    return recordTest(current, provider, { status: "success" });
  });
  return windowSettings(state, provider);
}

// Presets edited outside a command window have no bound service to check.
export const savePresets = (command: Command, edit: (library: Library) => Library) =>
  change((state) => updatePresets(state, command, edit));

export async function updateLibrary(
  provider: Provider,
  command: Command,
  edit: (library: Library) => Library,
) {
  const state = await change((current) => {
    requireBound(current, provider);
    return updatePresets(current, command, edit);
  });
  return windowSettings(state, provider);
}

export async function exportBackup() {
  return serializeBackup(await ready());
}

// Call only after the user confirms the preview. Local history is stored separately and is kept.
export async function importBackup(text: string) {
  const next = restoreState(parseBackup(text));
  const old = await commit(async () => {
    const saved = await readState();
    if (saved.status === "unavailable") throw new ServiceError(unreadable);
    const records = saved.status === "ready" ? saved.state.services : [];
    const ids = records.flatMap((record) => {
      const id = (record as { id?: unknown } | null)?.id;
      return typeof id === "string" ? [id] : [];
    });
    return { state: next, value: ids };
  });
  await Promise.all(old.map(clearCache));
  return next;
}

// The other command's runtime cannot reach `active`, so a running request rechecks storage.
// A failed read is retried on the next tick; the final validation still applies.
function watch(provider: Provider, controller: AbortController) {
  let timer: NodeJS.Timeout;
  let stopped = false;
  const schedule = () => {
    timer = setTimeout(async () => {
      const saved = await readState();
      if (stopped) return;
      if (
        saved.status !== "unavailable" &&
        !(saved.status === "ready" && boundService(saved.state, provider))
      ) {
        controller.abort();
      } else schedule();
    }, 500);
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

const changed = () => new ServiceError("Service settings changed. Reopen the command to continue.");

export const checkedGeneration: Generate = async (provider, messages, signal, update) => {
  const request = { provider, controller: new AbortController() };
  active.add(request);
  let unwatch: (() => void) | undefined;
  try {
    // A change that is still being written must be visible to this check.
    await pending;
    const checked = requireBound(await ready(), provider);
    if (!provider.model.trim()) throw changed();
    const status = await cachedModelStatus({ ...checked, model: provider.model });
    if (status === "retired" || status === "unsupported") {
      throw new ServiceError(
        status === "retired"
          ? "This model is retired. Choose another model."
          : "This model does not generate text. Choose another model.",
      );
    }
    // Settings may have changed while the cache was read.
    await pending;
    const service = requireBound(await ready(), provider);
    signal.throwIfAborted();
    request.controller.signal.throwIfAborted();
    const combined = AbortSignal.any([signal, request.controller.signal]);
    unwatch = watch(provider, request.controller);
    // Connection fields and the key come from storage, never from the window's snapshot.
    const result = await generate({ ...service, model: provider.model }, messages, combined, (value) => {
      if (!request.controller.signal.aborted) update(value);
    });
    // The periodic recheck may not have run since the last change, so verify again before returning.
    requireBound(await ready(), provider);
    if (request.controller.signal.aborted) throw changed();
    return result;
  } catch (error) {
    throw request.controller.signal.aborted ? changed() : error;
  } finally {
    unwatch?.();
    active.delete(request);
  }
};
