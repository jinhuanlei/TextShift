import { Clipboard, showToast, Toast } from "@raycast/api";
import { Completion, createEffects, EffectSettings } from "./completion";
import { appendHistory } from "./history";

export const effects = createEffects({ copy: (text) => Clipboard.copy(text), append: appendHistory });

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

export function onCompletion(entry: Completion, settings: EffectSettings, isCurrent: () => boolean) {
  void effects.complete(entry, settings, isCurrent).then((failed) => {
    // Raycast shows one toast at a time, so keep the copy retry when both effects fail.
    const unsaved = failed.historyFailed ? "History was not saved" : undefined;
    if (failed.copyFailed && isCurrent())
      return copyFailed(entry.result, isCurrent, "Automatic copy failed", unsaved);
    if (unsaved) return showToast({ style: Toast.Style.Failure, title: unsaved });
  });
}
