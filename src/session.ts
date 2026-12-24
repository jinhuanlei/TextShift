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
  // Set once the bound service is no longer usable. The window keeps its text and never sends again.
  locked?: string;
};

export class Session {
  private current?: AbortController;
  private started = false;
  // Whether the current source was sent and has not been edited or set back to a draft.
  private submitted = false;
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
    if (this.started || this.state.locked) return;
    this.started = true;
    if (this.state.settings.failedTest) {
      this.patch({ status: "error", error: this.state.settings.failedTest });
    } else if (this.state.source.trim()) void this.submit();
  }

  edit = (source: string) => {
    if (source === this.state.source) return;
    this.started = true;
    this.stop();
    this.submitted = false;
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

  // A completed result stays usable. Anything still in flight is dropped.
  lock = (message: string) => {
    if (this.state.locked) return;
    this.started = true;
    if (this.state.status === "complete") return this.patch({ locked: message });
    this.stop();
    this.patch({ locked: message, status: "cancelled", result: "", error: undefined });
  };

  // The window keeps its own model and preset selection, whatever the saved defaults are now.
  applyPreferences(next: Settings) {
    if (this.state.locked) return;
    const old = this.state.settings;
    const { selected } = this.library;
    const saved = next.presets[this.command];
    const library = {
      ...saved,
      selected: saved.items.some((item) => item.id === selected) ? selected : "general",
    };
    const { model } = old.provider;
    const settings: Settings = {
      ...next,
      provider: { ...next.provider, model },
      failedTest: next.provider.model === model ? next.failedTest : old.failedTest,
      presets: { ...next.presets, [this.command]: library },
    };
    const before = activePreset(this.library);
    const after = activePreset(library);
    const outdated =
      before.id !== after.id ||
      before.system !== after.system ||
      before.user !== after.user ||
      settings.failedTest !== old.failedTest ||
      (this.command === "translate" &&
        (settings.primary !== old.primary || settings.secondary !== old.secondary));
    if (!outdated) return this.patch({ settings });
    this.stop();
    this.submitted = false;
    this.patch({
      settings,
      result: "",
      status: settings.failedTest ? "error" : "draft",
      error: settings.failedTest,
    });
  }

  // Switches the model within the bound service. Submitted text runs again, a draft waits for Enter.
  changeModel(model: string, failedTest?: string) {
    const { settings, locked } = this.state;
    if (locked || !model.trim() || model === settings.provider.model) return;
    const rerun = this.submitted && !failedTest;
    this.stop();
    this.patch({
      settings: { ...settings, provider: { ...settings.provider, model }, failedTest },
      result: "",
      status: failedTest ? "error" : "draft",
      error: failedTest,
    });
    if (rerun) void this.submit();
  }

  private revise(change: Partial<Snapshot>, rerun: boolean) {
    const { status } = this.state;
    this.stop();
    this.submitted = false;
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
    if (this.state.locked) return;
    if (this.library.selected === id || !this.library.items.some((item) => item.id === id)) return;
    this.replaceLibrary({ ...this.library, selected: id }, true);
  }

  changeLanguage(side: keyof Languages, language: Language) {
    const { languages } = this.state;
    if (
      this.state.locked ||
      this.command !== "translate" ||
      languages[side].code === language.code ||
      !usesLanguage(activePreset(this.library), side)
    )
      return;
    this.revise({ languages: { ...languages, [side]: language } }, true);
  }

  // Unlike edit, this runs even when the source matches the current one.
  rerun = (source: string) => {
    if (this.state.locked) return;
    this.stop();
    this.started = true;
    this.patch({ source, status: "draft", result: "", error: undefined });
    void this.submit();
  };

  submit = async () => {
    const { settings, source, locked } = this.state;
    if (locked || !source.trim() || this.current) return;
    this.started = true;
    this.submitted = true;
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
      serviceName: settings.provider.name ?? settings.provider.kind,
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
