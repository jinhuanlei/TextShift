import type { Snapshot } from "./session";

export type Selection = { text: string; appPath: string };

async function readNonblank(read: () => Promise<string>, timeout: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      read(),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(""), timeout);
      }),
    ]);
    return text.trim() ? text : "";
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

export async function captureSelection(
  enabled: boolean,
  readText: (appPath: string) => Promise<string>,
  readApp: () => Promise<string>,
  timeout = 900,
): Promise<Selection> {
  if (!enabled) return { text: "", appPath: "" };
  // Bind the accessibility read to the app Raycast identified before opening the command.
  const started = Date.now();
  const appPath = await readNonblank(readApp, timeout);
  const remaining = timeout - (Date.now() - started);
  if (!appPath || remaining <= 0) return { text: "", appPath: "" };
  const text = await readNonblank(() => readText(appPath), remaining);
  return { text, appPath };
}

export function canReplace(original: Selection, view: Snapshot) {
  return (
    !!original.appPath &&
    !!original.text.trim() &&
    original.text === view.source &&
    view.status === "complete" &&
    !!view.result.trim()
  );
}

export async function replaceSelection(
  original: Selection,
  view: Snapshot,
  readCurrent: () => Promise<Selection>,
  isCurrent: () => boolean,
  paste: (result: string) => Promise<void>,
) {
  if (!canReplace(original, view) || !isCurrent()) return "stale";
  const current = await readCurrent();
  if (!isCurrent()) return "stale";
  if (current.appPath !== original.appPath || current.text !== original.text) return "changed";
  await paste(view.result);
  return "pasted";
}
