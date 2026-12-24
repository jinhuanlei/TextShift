import { LocalStorage } from "@raycast/api";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const key = "textshift.history";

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

// shortcut: serializes one command runtime only; simultaneous writes from two commands can lose one.
let pending: Promise<unknown> = Promise.resolve();
function queue<T>(task: () => Promise<T>) {
  const next = pending.then(task);
  pending = next.catch(() => {});
  return next;
}

// Unreadable data throws and stays untouched. Single bad records are skipped.
async function read(): Promise<HistoryEntry[]> {
  const raw = await LocalStorage.getItem<string>(key);
  if (raw === undefined) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    // The parser message can quote stored text.
  }
  if (!Array.isArray(data)) throw new Error("History data is damaged. Clear history to start again.");
  return data.flatMap((item) => {
    const parsed = entrySchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function write(entries: HistoryEntry[]) {
  return LocalStorage.setItem(key, JSON.stringify(entries));
}

function checkLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("History limit must be a positive integer.");
}

// Entries are stored newest first.
export function listHistory() {
  return queue(read);
}

export function appendHistory(entry: Omit<HistoryEntry, "id" | "timestamp">, limit: number) {
  return queue(async () => {
    checkLimit(limit);
    const next = entrySchema.parse({ ...entry, id: randomUUID(), timestamp: Date.now() });
    await write([next, ...(await read())].slice(0, limit));
  });
}

export function trimHistory(limit: number) {
  return queue(async () => {
    checkLimit(limit);
    const entries = await read();
    if (entries.length > limit) await write(entries.slice(0, limit));
  });
}

export function deleteHistory(id: string) {
  return queue(async () => write((await read()).filter((entry) => entry.id !== id)));
}

// Does not read first, so it also recovers from damaged data.
export function clearHistory() {
  return queue(() => LocalStorage.removeItem(key).then(() => {}));
}
