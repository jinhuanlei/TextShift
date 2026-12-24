import { LocalStorage } from "@raycast/api";
import { randomUUID } from "node:crypto";
import { z } from "zod";

// One key per entry: command runtimes never rewrite each other's records.
const prefix = "textshift.history.";

// Parsing strips unknown fields, so credentials and service URLs cannot be stored.
const entrySchema = z.object({
  id: z.string().min(1),
  timestamp: z.number(),
  command: z.enum(["translate", "polish"]),
  source: z.string(),
  result: z.string(),
  presetName: z.string(),
  serviceName: z.string(),
  model: z.string(),
  primary: z.string(),
  secondary: z.string(),
  sourceLanguage: z.string(),
  targetLanguage: z.string(),
});
export type HistoryEntry = z.infer<typeof entrySchema>;

// Orders calls within this runtime, such as an append followed by a clear.
let pending: Promise<unknown> = Promise.resolve();
function queue<T>(task: () => Promise<T>) {
  const next = pending.then(task);
  pending = next.catch(() => {});
  return next;
}

// Keeps call order for appends made in the same millisecond.
let last = 0;

// Storage and parser errors can quote stored text, so only fixed messages leave this module.
async function guard<T>(task: () => Promise<T>, message: string): Promise<T> {
  try {
    return await task();
  } catch {
    throw new Error(message);
  }
}

const readError = "Could not read history. Try again.";

async function storedItems() {
  const all = await guard(() => LocalStorage.allItems(), readError);
  return Object.entries(all).filter(([key]) => key.startsWith(prefix));
}

function parse(key: string, raw: unknown) {
  try {
    const parsed = entrySchema.safeParse(JSON.parse(String(raw)));
    if (parsed.success && key === prefix + parsed.data.id) return [parsed.data];
  } catch {
    // Damaged records are skipped and stay stored until history is cleared.
  }
  return [];
}

// Newest first. The id tie-break gives every runtime the same order, so they trim the same entries.
function sorted(items: [string, unknown][]) {
  return items
    .flatMap(([key, raw]) => parse(key, raw))
    .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? -1 : 1));
}

async function remove(keys: string[], message: string) {
  const results = await Promise.allSettled(keys.map(async (key) => LocalStorage.removeItem(key)));
  if (results.some((result) => result.status === "rejected")) throw new Error(message);
}

async function prune(limit: number) {
  const old = sorted(await storedItems()).slice(limit);
  await remove(
    old.map((entry) => prefix + entry.id),
    "Could not trim history. Try again.",
  );
}

function checkLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("History limit must be a positive integer.");
}

export function listHistory() {
  return queue(async () => {
    const items = await storedItems();
    const entries = sorted(items);
    if (items.length && !entries.length)
      throw new Error("History data is damaged. Clear history to start again.");
    return entries;
  });
}

export function appendHistory(entry: Omit<HistoryEntry, "id" | "timestamp">, limit: number) {
  last = Math.max(Date.now(), last + 1);
  const stamp = { id: randomUUID(), timestamp: last };
  return queue(async () => {
    checkLimit(limit);
    await guard(async () => {
      const next = entrySchema.parse({ ...entry, ...stamp });
      await LocalStorage.setItem(prefix + next.id, JSON.stringify(next));
    }, "Could not save history.");
    // Write first, so the last runtime to trim sees every entry.
    // The entry is saved, so a failed trim is not an error here. The next trim retries it.
    await prune(limit).catch(() => {});
  });
}

export function trimHistory(limit: number) {
  return queue(async () => {
    checkLimit(limit);
    await prune(limit);
  });
}

export function deleteHistory(id: string) {
  return queue(() => remove([prefix + id], "Could not delete the history entry. Try again."));
}

// Removes damaged records too. Entries appended by another runtime after the snapshot remain.
export function clearHistory() {
  return queue(async () => {
    const items = await storedItems();
    await remove(
      items.map(([key]) => key),
      "Could not clear all history. Try again.",
    );
  });
}
