import { LocalStorage } from "@raycast/api";
import { loadSettings, Provider, Settings, settingsSchema } from "./config";
import { Generate, generate, ServiceError } from "./service";

const key = "textshift.settings";

export function readSettings() {
  return loadSettings(() => LocalStorage.getItem(key));
}

export function sameProvider(a: Provider, b: Provider) {
  return a.kind === b.kind && a.base === b.base && a.model === b.model;
}

// Serialize preference updates so a slow style change cannot overwrite a newer save.
let pending = Promise.resolve();
function write(build: () => Promise<Settings>) {
  const next = pending.then(async () => {
    const settings = settingsSchema.parse(await build());
    await LocalStorage.setItem(key, JSON.stringify(settings));
  });
  pending = next.catch(() => {});
  return next;
}

export function saveSettings(settings: Settings) {
  return write(async () => settings);
}

async function boundSettings(provider: Provider) {
  const saved = await readSettings();
  if (saved.status !== "ready" || !sameProvider(saved.settings.provider, provider)) {
    throw new ServiceError("Service settings changed or could not be read. Reopen the command to continue.");
  }
  return saved.settings;
}

export function updatePreferences(
  provider: Provider,
  changes: Partial<Pick<Settings, "polishStyle" | "failedTest">>,
) {
  return write(async () => ({ ...(await boundSettings(provider)), ...changes }));
}

export const checkedGeneration: Generate = async (provider, messages, signal, update) => {
  await boundSettings(provider);
  signal.throwIfAborted();
  return generate(provider, messages, signal, update);
};
