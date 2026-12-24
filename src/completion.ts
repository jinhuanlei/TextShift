import type { HistoryEntry } from "./history";

export type Completion = Omit<HistoryEntry, "id" | "timestamp">;
export type EffectSettings = { autoCopy: boolean; saveHistory: boolean; historyLimit: number };

const ignore = () => {};

export function createEffects(io: {
  copy: (text: string) => Promise<void>;
  append: (entry: Completion, limit: number) => Promise<void>;
}) {
  let clipboard = Promise.resolve();
  let history = Promise.resolve();

  // Every clipboard write is queued, so a slow older write cannot land after a newer one.
  // Resolves false when the text went stale before its turn.
  function copy(text: string, isCurrent: () => boolean = () => true) {
    const next = clipboard.then(async () => {
      if (!isCurrent()) return false;
      await io.copy(text);
      return true;
    });
    clipboard = next.then(ignore, ignore);
    return next;
  }

  async function complete(entry: Completion, settings: EffectSettings, isCurrent: () => boolean) {
    const copying = settings.autoCopy ? copy(entry.result, isCurrent) : Promise.resolve(false);
    const saving = settings.saveHistory
      ? (async () => io.append(entry, settings.historyLimit))()
      : Promise.resolve();
    history = Promise.allSettled([history, saving]).then(ignore);
    const [copied, saved] = await Promise.allSettled([copying, saving]);
    return { copyFailed: copied.status === "rejected", historyFailed: saved.status === "rejected" };
  }

  // Await this before closing the window, which can unload the command mid-write.
  const settled = () => Promise.all([clipboard, history]).then(ignore);

  return { copy, complete, settled };
}
