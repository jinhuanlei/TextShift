import { LocalStorage } from "@raycast/api";
import { Command, loadSettings, Provider, Settings, settingsSchema } from "./config";
import { Library } from "./presets";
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
    return settings;
  });
  pending = next.then(
    () => {},
    () => {},
  );
  return next;
}

// With `previous`, this updates that provider's settings and keeps the stored presets.
// Without it, this is a full write for first-run setup.
export function saveSettings(settings: Settings, previous?: Provider) {
  return write(async () =>
    previous ? { ...settings, presets: (await boundSettings(previous)).presets } : settings,
  );
}

async function boundSettings(provider: Provider) {
  const saved = await readSettings();
  if (saved.status !== "ready" || !sameProvider(saved.settings.provider, provider)) {
    throw new ServiceError("Service settings changed or could not be read. Reopen the command to continue.");
  }
  return saved.settings;
}

export function clearFailedTest(provider: Provider) {
  return write(async () => ({ ...(await boundSettings(provider)), failedTest: undefined }));
}

export function updateLibrary(provider: Provider, command: Command, change: (library: Library) => Library) {
  return write(async () => {
    const settings = await boundSettings(provider);
    const next = change(settings.presets[command]);
    return { ...settings, presets: { ...settings.presets, [command]: next } };
  });
}

export const checkedGeneration: Generate = async (provider, messages, signal, update) => {
  await boundSettings(provider);
  signal.throwIfAborted();
  return generate(provider, messages, signal, update);
};
