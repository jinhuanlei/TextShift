import { LocalStorage } from "@raycast/api";
import { createModelStore, persistentScope } from "./model-discovery";
import { Connection, modelStatus, ModelStatus } from "./model-list";
import type { Provider } from "./provider";
import { describeError, discoverModels } from "./service";

export const modelStore = createModelStore({
  discover: discoverModels,
  describe: describeError,
  now: Date.now,
  storage: {
    getItem: (key) => LocalStorage.getItem<string>(key),
    setItem: (key, value) => LocalStorage.setItem(key, value),
    removeItem: (key) => LocalStorage.removeItem(key),
  },
});

export function clearModelCache(id: string): Promise<void> {
  return modelStore.clear(id);
}

export function recordRecentModel(provider: Connection, model: string) {
  return modelStore.recordRecent(provider, model);
}

/** The latest known status of the provider's model, however old. It never sends a request. */
export async function cachedModelStatus(provider: Provider): Promise<ModelStatus> {
  const key = modelStore.fingerprint(provider, provider);
  const entry = await modelStore.cached(key, persistentScope(provider, provider));
  return modelStatus(provider.model, entry?.models);
}
