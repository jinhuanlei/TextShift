import { Action, ActionPanel, Form, Icon, Keyboard, showToast, Toast } from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { defaults, normalizeURL, ollamaURL, Provider, providerSchema, Settings } from "./config";
import { trimHistory } from "./history";
import { describeError, listModels, ServiceError, testConnection } from "./service";
import { saveSettings } from "./storage";

type Props = {
  existing?: Settings;
  onSave: (settings: Settings) => void;
  onCancel: () => void;
};

const manual = "manual";
type TestState = { status: "checking" | "success" | "failed"; message: string };

export function Setup({ existing, onSave, onCancel }: Props) {
  const [kind, setKind] = useState<Provider["kind"]>(existing?.provider.kind ?? "Ollama");
  const [base, setBase] = useState(existing?.provider.base ?? ollamaURL);
  const [chosen, setChosen] = useState<string | undefined>(existing?.provider.model);
  const [custom, setCustom] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [hint, setHint] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [check, setCheck] = useState<TestState | undefined>(
    existing?.failedTest ? { status: "failed", message: existing.failedTest } : undefined,
  );
  const testing = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const [autoLoad, setAutoLoad] = useState(existing?.autoLoad ?? true);
  const [primary, setPrimary] = useState<string>(existing?.primary ?? defaults.primary);
  const [secondary, setSecondary] = useState<string>(existing?.secondary ?? defaults.secondary);
  const [autoCopy, setAutoCopy] = useState(existing?.autoCopy ?? defaults.autoCopy);
  const [saveHistory, setSaveHistory] = useState(existing?.saveHistory ?? defaults.saveHistory);
  const [historyLimit, setHistoryLimit] = useState(String(existing?.historyLimit ?? defaults.historyLimit));
  const [error, setError] = useState("");

  function invalidate() {
    testing.current?.abort();
    testing.current = null;
    setCheck(undefined);
    setError("");
  }

  function changeBase(value: string) {
    invalidate();
    setBase(value);
    setChosen(undefined);
    setCustom("");
    setModels([]);
    setHint("");
  }

  useEffect(() => () => testing.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(false);
    try {
      normalizeURL(base);
    } catch {
      return;
    }
    setLoading(true);
    // Only coalesce URL edits for model discovery. Source edits never start a request.
    const timer = setTimeout(async () => {
      try {
        const ids = await listModels(kind, base, controller.signal);
        if (controller.signal.aborted) return;
        setModels(ids);
        setChosen((current) => current ?? ids[0]);
        setHint(ids.length ? "" : "No models found. Enter a model ID or refresh after installing a model.");
      } catch {
        if (!controller.signal.aborted)
          setHint("Could not load models. Check the address, refresh, or enter a model ID.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [kind, base, refresh]);

  const model = chosen ? chosen : custom;
  const options = chosen && !models.includes(chosen) ? [chosen, ...models] : models;

  function validate() {
    const parsed = providerSchema.safeParse({ kind, base, model });
    if (!parsed.success) {
      setError(
        parsed.error.issues[0]?.path[0] === "base"
          ? "Enter a valid HTTP(S) base URL without credentials or query parameters."
          : "Select a model or enter its ID.",
      );
      return;
    }
    setError("");
    return parsed.data;
  }

  async function test() {
    if (testing.current || saving.current) return;
    const provider = validate();
    if (!provider) return;
    const controller = new AbortController();
    testing.current = controller;
    setCheck({ status: "checking", message: "Waiting for the model…" });
    try {
      await testConnection(provider, controller.signal);
      if (!controller.signal.aborted)
        setCheck({ status: "success", message: `Connected to ${kind} · ${provider.model}` });
    } catch (e) {
      if (!controller.signal.aborted) setCheck({ status: "failed", message: describeError(e) });
    } finally {
      if (testing.current === controller) testing.current = null;
    }
  }

  async function save() {
    if (saving.current || testing.current) return;
    const provider = validate();
    if (!provider) return;
    if (
      !primary.trim() ||
      !secondary.trim() ||
      primary.trim().toLowerCase() === secondary.trim().toLowerCase()
    ) {
      setError("Enter two different language names in English.");
      return;
    }
    const limit = Number(historyLimit.trim());
    if (!/^\d+$/.test(historyLimit.trim()) || !Number.isSafeInteger(limit) || limit < 1) {
      setError("Enter the history limit as a positive whole number.");
      return;
    }
    saving.current = true;
    const next: Settings = {
      ...(existing ?? defaults),
      provider,
      autoLoad,
      primary: primary.trim(),
      secondary: secondary.trim(),
      autoCopy,
      saveHistory,
      historyLimit: limit,
      failedTest: check?.status === "failed" ? check.message : undefined,
    };
    try {
      const saved = await saveSettings(next, existing?.provider);
      // Settings are already stored, so a trim failure must not be reported as a failed save.
      const trimError = existing
        ? await trimHistory(saved.historyLimit).then(
            () => undefined,
            (e: unknown) => (e instanceof Error ? e.message : "Save Settings again to retry."),
          )
        : undefined;
      onSave(saved);
      // Shown after onSave so it replaces the success toast.
      if (trimError)
        await showToast({
          style: Toast.Style.Failure,
          title: "Settings saved, history not trimmed",
          message: trimError,
        });
    } catch (e) {
      setError(
        e instanceof ServiceError
          ? e.message
          : "Could not save settings. Your input is still here. Try again.",
      );
    } finally {
      saving.current = false;
    }
  }

  return (
    <Form
      navigationTitle={existing ? "TextShift Settings" : "Add Provider"}
      isLoading={loading || check?.status === "checking"}
      actions={
        <ActionPanel>
          {check?.status === "checking" ? (
            <Action title="Cancel Test" icon={Icon.Stop} onAction={invalidate} />
          ) : (
            <Action.SubmitForm title={existing ? "Save Settings" : "Save and Continue"} onSubmit={save} />
          )}
          <Action
            title="Refresh Models"
            icon={Icon.ArrowClockwise}
            shortcut={Keyboard.Shortcut.Common.Refresh}
            onAction={() => setRefresh((n) => n + 1)}
          />
          {check?.status !== "checking" && (
            <Action
              title="Test Connection"
              icon={Icon.Bolt}
              shortcut={{ modifiers: ["cmd"], key: "t" }}
              onAction={test}
            />
          )}
          <Action title="Cancel" onAction={onCancel} />
        </ActionPanel>
      }
    >
      <Form.Dropdown
        id="kind"
        title="Provider"
        value={kind}
        onChange={(v) => {
          if (v === kind) return;
          setKind(v === "Ollama" ? "Ollama" : "Custom");
          changeBase(v === "Ollama" ? ollamaURL : "");
        }}
      >
        <Form.Dropdown.Item value="Ollama" title="Ollama" icon={Icon.Desktop} />
        <Form.Dropdown.Item value="Custom" title="Custom · Chat Completions" icon={Icon.Network} />
      </Form.Dropdown>
      <Form.TextField
        id="base"
        title="Base URL"
        value={base}
        onChange={(value) => {
          if (value !== base) changeBase(value);
        }}
        placeholder="http://localhost:8080/v1"
        info="Use a Chat Completions endpoint that works without an API key."
      />
      <Form.Dropdown
        id="model"
        title="Model"
        value={chosen ? "id:" + chosen : manual}
        onChange={(v) => {
          const next = v === manual ? "" : v.slice(3);
          if (next !== chosen) {
            invalidate();
            setChosen(next);
          }
        }}
      >
        {options.map((id) => (
          <Form.Dropdown.Item key={id} value={"id:" + id} title={id} />
        ))}
        <Form.Dropdown.Item value={manual} title="Enter Model ID…" icon={Icon.Pencil} />
      </Form.Dropdown>
      {!chosen && (!loading || chosen === "") && (
        <Form.TextField
          id="custom"
          title="Model ID"
          placeholder="team/model:latest"
          value={custom}
          onChange={(v) => {
            invalidate();
            setChosen("");
            setCustom(v);
          }}
        />
      )}
      {hint && <Form.Description text={hint} />}
      <Form.Description
        title="Test Connection"
        text="⌘T sends a short test message and may incur usage. ⌘R refreshes models."
      />
      {check && (
        <Form.Description
          title={check.status === "failed" ? "Test Failed" : "Connection"}
          text={check.message}
        />
      )}
      {existing && (
        <>
          <Form.Separator />
          <Form.Checkbox
            id="autoLoad"
            title="Input"
            label="Auto-load selected text"
            value={autoLoad}
            onChange={setAutoLoad}
          />
          <Form.TextField id="primary" title="Primary Language" value={primary} onChange={setPrimary} />
          <Form.TextField id="secondary" title="Second Language" value={secondary} onChange={setSecondary} />
          <Form.Description text="Use English language names. Provider and model changes apply next time you open a command." />
          <Form.Separator />
          <Form.Checkbox
            id="autoCopy"
            title="Result"
            label="Copy completed results automatically"
            value={autoCopy}
            onChange={setAutoCopy}
          />
          <Form.Checkbox
            id="saveHistory"
            title="History"
            label="Save completed results locally"
            value={saveHistory}
            onChange={setSaveHistory}
          />
          <Form.TextField
            id="historyLimit"
            title="History Limit"
            value={historyLimit}
            onChange={setHistoryLimit}
          />
          <Form.Description text="Lowering the limit deletes the oldest entries. Turning history off keeps existing entries." />
        </>
      )}
      {error && <Form.Description title="Check Settings" text={error} />}
    </Form>
  );
}
