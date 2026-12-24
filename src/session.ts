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
  private listeners = new Set<() => void>();
  private state: Snapshot;

  constructor(
    readonly command: Command,
    settings: Settings,
    selection: string,
    private generate: Generate,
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

  submit = async () => {
    const { settings, source } = this.state;
    if (!source.trim() || this.current) return;
    this.started = true;
    const request = new AbortController();
    this.current = request;
    this.patch({ status: "running", result: "", error: undefined });
    try {
      const result = await this.generate(
        settings.provider,
        messages(this.command, settings, source, this.state.languages),
        request.signal,
        (text) => {
          if (this.current === request) this.patch({ result: text });
        },
      );
      if (this.current === request) {
        // Presets may have been saved while this request ran, so patch the current settings.
        this.patch({
          status: "complete",
          result,
          settings: { ...this.state.settings, failedTest: undefined },
        });
      }
    } catch (error) {
      if (this.current === request) this.patch({ status: "error", error: describeError(error), result: "" });
    } finally {
      if (this.current === request) this.current = undefined;
    }
  };
}
