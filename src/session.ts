import type { Completion } from "./completion";
import { Command, Settings } from "./config";
import { activePreset, Library } from "./presets";
import { automatic, Language, Languages, messages, usesLanguage } from "./prompts";
import { describeError, Generate } from "./service";

export type Snapshot = {
  source: string;
  result: string;
  status: "draft" | "running" | "complete" | "error" | "cancelled";
  error?: string;
  settings: Settings;
  languages: Languages;
};

export class Session {
  private current?: AbortController;
  private started = false;
  // The completion whose result is still the one on screen.
  private latest?: Completion;
  private listeners = new Set<() => void>();
  private state: Snapshot;

  constructor(
    readonly command: Command,
    settings: Settings,
    selection: string,
    private generate: Generate,
    private onComplete?: (entry: Completion, settings: Settings, isCurrent: () => boolean) => void,
  ) {
    this.state = { settings, languages: automatic, source: selection, result: "", status: "draft" };
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private patch(change: Partial<Snapshot>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }

  mount() {
    // React can replay setup and cleanup before the first commit settles.
    // Only the surviving mount should consume the one automatic submission.
    let active = true;
    queueMicrotask(() => {
      if (active) this.start();
    });
    return () => {
      active = false;
      this.cancel();
      // A finished result must not be copied or saved after the window is gone.
      this.latest = undefined;
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (this.state.settings.failedTest) {
      this.patch({ status: "error", error: this.state.settings.failedTest });
    } else if (this.state.source.trim()) void this.submit();
  }

  edit = (source: string) => {
    if (source === this.state.source) return;
    this.started = true;
    this.stop();
    this.patch({ source, status: "draft", result: "", error: undefined });
  };

  private stop() {
    this.latest = undefined;
    this.current?.abort();
    this.current = undefined;
  }

  cancel = () => {
    if (!this.current) return;
    this.stop();
    this.patch({ status: "cancelled", result: "" });
  };

  applyPreferences(settings: Settings) {
    this.cancel();
    const languageChanged =
      this.command === "translate" &&
      (settings.primary !== this.state.settings.primary ||
        settings.secondary !== this.state.settings.secondary);
    if (languageChanged || settings.failedTest || this.state.settings.failedTest) {
      this.latest = undefined;
      this.patch({
        settings,
        result: "",
        status: settings.failedTest ? "error" : "draft",
        error: settings.failedTest,
      });
    } else {
      this.patch({ settings });
    }
  }

  private revise(change: Partial<Snapshot>, rerun: boolean) {
    const { status } = this.state;
    this.stop();
    this.patch({ ...change, status: "draft", result: "", error: undefined });
    if (rerun && (status === "complete" || status === "running")) void this.submit();
  }

  get library() {
    return this.state.settings.presets[this.command];
  }

  // A save can finish after a newer selection, so keep ours unless that preset was deleted.
  applyLibrary(saved: Library) {
    const { selected } = this.library;
    const kept = saved.items.some((item) => item.id === selected);
    this.replaceLibrary({ ...saved, selected: kept ? selected : "general" }, false);
  }

  // Changing an active template invalidates the output. Only explicit selection reruns it.
  private replaceLibrary(library: Library, rerun: boolean) {
    const { settings } = this.state;
    const before = activePreset(this.library);
    const next = activePreset(library);
    const change = { settings: { ...settings, presets: { ...settings.presets, [this.command]: library } } };
    if (before.id !== next.id || before.system !== next.system || before.user !== next.user)
      this.revise(change, rerun);
    else this.patch(change);
  }

  selectPreset(id: string) {
    if (this.library.selected === id || !this.library.items.some((item) => item.id === id)) return;
    this.replaceLibrary({ ...this.library, selected: id }, true);
  }

  changeLanguage(side: keyof Languages, language: Language) {
    const { languages } = this.state;
    if (
      this.command !== "translate" ||
      languages[side].code === language.code ||
      !usesLanguage(activePreset(this.library), side)
    )
      return;
    this.revise({ languages: { ...languages, [side]: language } }, true);
  }

  // Unlike edit, this runs even when the source matches the current one.
  rerun = (source: string) => {
    this.stop();
    this.started = true;
    this.patch({ source, status: "draft", result: "", error: undefined });
    void this.submit();
  };

  submit = async () => {
    const { settings, source } = this.state;
    if (!source.trim() || this.current) return;
    this.started = true;
    const request = new AbortController();
    this.current = request;
    this.latest = undefined;
    // Capture what was sent now, since presets can change while the request runs.
    const { languages } = this.state;
    const preset = activePreset(this.library);
    // A fixed-language preset ignores an override, so do not record a stale one.
    const recorded = (side: keyof Languages) =>
      usesLanguage(preset, side) ? languages[side].name : "Set by preset";
    const translating = this.command === "translate";
    const submitted: Omit<Completion, "result"> = {
      command: this.command,
      source,
      presetName: preset.name,
      serviceName: settings.provider.kind,
      model: settings.provider.model,
      primary: settings.primary,
      secondary: settings.secondary,
      sourceLanguage: translating ? recorded("source") : "auto",
      targetLanguage: translating ? recorded("target") : "same",
    };
    this.patch({ status: "running", result: "", error: undefined });
    try {
      const result = await this.generate(
        settings.provider,
        messages(this.command, settings, source, languages),
        request.signal,
        (text) => {
          if (this.current === request) this.patch({ result: text });
        },
      );
      if (this.current === request) {
        const entry = { ...submitted, result };
        this.latest = entry;
        // Presets may have been saved while this request ran, so patch the current settings.
        this.patch({
          status: "complete",
          result,
          settings: { ...this.state.settings, failedTest: undefined },
        });
        // A listener may have revised the session during the patch.
        if (this.current === request) {
          try {
            this.onComplete?.(entry, settings, () => this.latest === entry);
          } catch {
            // A side effect must not turn a good result into a failed request.
          }
        }
      }
    } catch (error) {
      if (this.current === request) this.patch({ status: "error", error: describeError(error), result: "" });
    } finally {
      if (this.current === request) this.current = undefined;
    }
  };
}
