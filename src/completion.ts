import type { HistoryEntry } from "./history";

export type Completion = Omit<HistoryEntry, "id" | "timestamp">;
export type EffectSettings = { autoCopy: boolean; saveHistory: boolean; historyLimit: number };

const ignore = () => {};

export function createEffects(io: {
  // The shared settings as they are now. Another command can change them while a request runs.
  read: () => Promise<EffectSettings>;
  copy: (text: string) => Promise<void>;
  append: (entry: Completion, limit: number) => Promise<void>;
}) {
  let clipboard = Promise.resolve();
  let history = Promise.resolve();

  // Every clipboard write is queued, so a slow older write cannot land after a newer one.
  // Resolves false when the text went stale before its turn.
  function copy(text: string, isCurrent: () => boolean = () => true, allowed?: () => Promise<boolean>) {
    const next = clipboard.then(async () => {
      if (!isCurrent()) return false;
      if (allowed && (!(await allowed()) || !isCurrent())) return false;
      await io.copy(text);
      return true;
    });
    clipboard = next.then(ignore, ignore);
    return next;
  }

  // The settings at submission can only narrow what runs. A disabled run is never opted back in.
  // Both queues are joined before the first await, so settled() covers the settings read.
  async function complete(entry: Completion, submitted: EffectSettings, isCurrent: () => boolean) {
    let settingsFailed = false;
    // One snapshot drives both effects, so a failed read skips both even if a later one would work.
    const snapshot =
      submitted.autoCopy || submitted.saveHistory
        ? (async () => io.read())().catch(() => {
            settingsFailed = true;
            return undefined;
          })
        : Promise.resolve(undefined);
    const copying = submitted.autoCopy
      ? copy(entry.result, isCurrent, async () => !!(await snapshot)?.autoCopy)
      : Promise.resolve(false);
    const saving = submitted.saveHistory
      ? (async () => {
          const now = await snapshot;
          if (now?.saveHistory && isCurrent()) await io.append(entry, now.historyLimit);
        })()
      : Promise.resolve();
    history = Promise.allSettled([history, saving]).then(ignore);
    const [copied, saved] = await Promise.allSettled([copying, saving]);
    return {
      settingsFailed,
      copyFailed: copied.status === "rejected",
      historyFailed: saved.status === "rejected",
    };
  }

  // Await this before closing the window, which can unload the command mid-write.
  const settled = () => Promise.all([clipboard, history]).then(ignore);

  return { copy, complete, settled };
}
