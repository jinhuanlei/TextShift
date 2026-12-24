import { Command, Settings, Style } from "./config";
import { messages } from "./prompts";
import { describeError, Generate } from "./service";

export type Snapshot = {
  source: string;
  result: string;
  status: "draft" | "running" | "complete" | "error" | "cancelled";
  error?: string;
  settings: Settings;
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
    this.state = { settings, source: selection, result: "", status: "draft" };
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

  changeStyle(style: Style) {
    const { settings, status } = this.state;
    if (this.command !== "polish" || settings.polishStyle === style) return;
    this.stop();
    this.patch({
      settings: { ...settings, polishStyle: style },
      status: "draft",
      result: "",
      error: undefined,
    });
    if (status === "complete" || status === "running") void this.submit();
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
        messages(this.command, settings, source),
        request.signal,
        (text) => {
          if (this.current === request) this.patch({ result: text });
        },
      );
      if (this.current === request) {
        this.patch({ status: "complete", result, settings: { ...settings, failedTest: undefined } });
      }
    } catch (error) {
      if (this.current === request) this.patch({ status: "error", error: describeError(error), result: "" });
    } finally {
      if (this.current === request) this.current = undefined;
    }
  };
}
