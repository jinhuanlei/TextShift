import { Clipboard, showToast, Toast } from "@raycast/api";
import { Completion, createEffects } from "./completion";
import type { Settings } from "./config";
import { appendHistory } from "./history";
import { recordRecentModel } from "./model-cache";
import { clearFailedTest, readPreferences } from "./storage";

const actions = createEffects({
  read: readPreferences,
  copy: (text) => Clipboard.copy(text),
  append: appendHistory,
});

// Model bookkeeping in flight, so closing the window does not cut it off.
let recording: Promise<unknown> = Promise.resolve();

export const effects = {
  ...actions,
  settled: () => Promise.all([actions.settled(), recording]).then(() => {}),
};

// Resolves false when a recovered connection status could not be saved.
function recordModel({ provider, failedTest }: Settings) {
  const recent = (async () => recordRecentModel(provider, provider.model))().catch(() => {});
  const cleared = failedTest
    ? (async () => clearFailedTest(provider))().then(
        () => true,
        () => false,
      )
    : Promise.resolve(true);
  const done = Promise.all([recent, cleared]).then(([, saved]) => saved);
  recording = Promise.all([recording, done]);
  return done;
}

// The retry only writes the clipboard. It never generates again.
export function copyFailed(
  text: string,
  isCurrent: () => boolean = () => true,
  title = "Copy failed",
  message?: string,
) {
  return showToast({
    style: Toast.Style.Failure,
    title,
    message,
    primaryAction: {
      title: "Retry Copy",
      onAction: (toast) => {
        void toast.hide();
        void effects.copy(text, isCurrent).then(
          (copied) =>
            showToast(
              copied
                ? { style: Toast.Style.Success, title: "Copied" }
                : { style: Toast.Style.Failure, title: "The result changed. Nothing was copied." },
            ),
          () => copyFailed(text, isCurrent),
        );
      },
    },
  });
}

export function onCompletion(entry: Completion, settings: Settings, isCurrent: () => boolean) {
  const recorded = recordModel(settings);
  void Promise.all([effects.complete(entry, settings, isCurrent), recorded]).then(([failed, statusSaved]) => {
    // Nothing to report once the result is gone, including after the window closed.
    if (!isCurrent()) return;
    if (failed.settingsFailed)
      return copyFailed(
        entry.result,
        isCurrent,
        "Could not read settings",
        "Automatic actions were skipped. You can still copy the result.",
      );
    // Raycast shows one toast at a time, so keep the copy retry when both effects fail.
    const unsaved = failed.historyFailed ? "History was not saved" : undefined;
    if (failed.copyFailed) return copyFailed(entry.result, isCurrent, "Automatic copy failed", unsaved);
    const problem = unsaved ?? (statusSaved ? undefined : "Could not save connection status");
    if (problem) return showToast({ style: Toast.Style.Failure, title: problem });
  });
}
