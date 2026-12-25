import type { Thinking } from "./provider";
import { Action, ActionPanel, Form, Icon, Keyboard } from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { draftDelay } from "./model-discovery";
import { parseModelID, selectableModel } from "./model-list";
import { ModelFormFields, useModelDiscovery } from "./model-picker";
import type { Provider } from "./provider";
import { describeError, ollamaCapability, ServiceError, testConnection } from "./service";
import {
  buildProvider,
  choosePreset,
  confirmKey,
  connection,
  connectionBlock,
  createCapabilityCheck,
  createTestRunner,
  Draft,
  editKey,
  endpointPreview,
  freeName,
  initialDraft,
  Kind,
  nameError,
  needsKeyConfirmation,
  presets,
  protocolChoices,
  protocolTitles,
  sameSelection,
  TestState,
  withUnsupported,
} from "./service-draft";

type Props = {
  existing?: Provider;
  /** Names of the stored services. The edited service's own name is ignored. */
  names?: string[];
  /**
   * Called only after the user confirmed the key for the current host, so storage may
   * accept a stored key on a new host.
   */
  onSave: (provider: Provider, test: TestState) => Promise<void>;
  onCancel: () => void;
  onImport?: () => void;
  onDelete?: () => void;
  onMakeDefault?: () => void;
  initialTest?: TestState;
};

const icons: Record<Kind, Icon> = {
  OpenAI: Icon.Stars,
  Gemini: Icon.Stars,
  Claude: Icon.Stars,
  Ollama: Icon.Desktop,
  Custom: Icon.Network,
};

export function ServiceForm(props: Props) {
  const { existing, names = [], onSave, onCancel, onImport, onDelete, onMakeDefault, initialTest } = props;
  const [draft, setDraft] = useState(() => initialDraft(existing));
  const [check, setCheck] = useState<TestState>(initialTest ?? { status: "untested" });
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [checker] = useState(() => createCapabilityCheck(ollamaCapability));
  const [runner] = useState(() =>
    createTestRunner(async (provider, signal) => {
      // generate refuses a model that this check found unable to generate text.
      await checker.check(provider);
      signal.throwIfAborted();
      await testConnection(provider, signal);
    }),
  );
  const [unsupported, setUnsupported] = useState<Provider>();
  const [refreshes, setRefreshes] = useState(0);
  const saving = useRef(false);
  /** Counts changes and exits, so a save that was waiting does not store an abandoned draft. */
  const edits = useRef(0);
  useEffect(
    () => () => {
      edits.current++;
      runner.cancel();
      checker.forget();
    },
    [runner, checker],
  );

  // A closed gate gets an empty address, so discovery cannot send anything.
  const blocked = connectionBlock(draft);
  const request = connection(draft, existing);
  const found = useModelDiscovery(blocked ? { ...request, base: "" } : request, {
    saved: existing,
    keyBase: draft.keyOrigin,
  });
  // Only the selected Ollama model is asked about, never the whole list.
  const model = parseModelID(draft.model);
  const selection: Provider | undefined =
    draft.kind === "Ollama" && model && !blocked ? { ...request, model } : undefined;
  const nonText = !!selection && !!unsupported && sameSelection(unsupported, selection);
  const models = withUnsupported(found.models, draft.model, nonText);
  const discovery = { ...found, models, ...(blocked ? { blocked } : {}) };
  const usable = !model || selectableModel(model, models);
  // What an empty Name saves as. The service's own name is free for it to take again.
  const fallback = freeName(
    draft.kind,
    names.filter((name) => name !== existing?.name),
  );

  useEffect(() => {
    if (!selection) return checker.forget();
    let current = true;
    // The delay keeps a manually typed ID from sending a request per character.
    const timer = setTimeout(() => {
      checker.check(selection).then(
        (capability) => {
          if (current) setUnsupported(capability === "unsupported" ? selection : undefined);
        },
        () => {},
      );
    }, draftDelay);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [checker, selection?.base, selection?.apiKey, selection?.model, refreshes]);

  function stopTest() {
    runner.cancel();
    setTesting(false);
  }

  /** For every change that affects the request. It voids the previous test result. */
  function change(next: Draft) {
    edits.current++;
    stopTest();
    setCheck({ status: "untested" });
    setError("");
    setDraft(next);
  }

  function leave(action: () => void) {
    edits.current++;
    stopTest();
    action();
  }

  async function test() {
    if (testing || saving.current) return;
    const { provider, error: problem } = buildProvider(draft, existing, models);
    if (!provider) return setError(problem);
    setError("");
    setTesting(true);
    setCheck({ status: "untested" });
    const result = await runner.start(provider, describeError);
    if (!result) return;
    setTesting(false);
    setCheck(result);
  }

  async function save() {
    if (testing || saving.current) return;
    const { provider, error: problem } = buildProvider(draft, existing, models);
    const invalid = nameError(draft, names, existing) ?? problem;
    if (invalid || !provider) return setError(invalid ?? "Check the service settings.");
    saving.current = true;
    setError("");
    try {
      // A save pressed before the background check finishes must wait for it.
      const started = edits.current;
      const capability = await checker.check(provider).catch(() => "unknown" as const);
      if (started !== edits.current) return;
      if (capability === "unsupported") {
        setUnsupported(provider);
        const marked = withUnsupported(found.models, provider.model, true);
        return setError(buildProvider(draft, existing, marked).error ?? "");
      }
      await onSave({ ...provider, name: draft.name.trim() || fallback }, check);
    } catch (e) {
      setError(
        e instanceof ServiceError ? e.message : "Could not save. Your input is still here. Try again.",
      );
    } finally {
      saving.current = false;
    }
  }

  const preset = presets[draft.kind];
  const serviceName = draft.name.trim() || fallback;
  const duplicate = nameError(draft, names, existing);
  const status = testing
    ? "Waiting for the model…"
    : check.status === "success"
      ? `Test succeeded: ${serviceName} · ${draft.model}`
      : check.status === "failed"
        ? `Test failed: ${check.message}\n${usable ? "You can edit, retry, or save anyway." : "Choose another model."}`
        : "Not tested.";

  return (
    <Form
      navigationTitle={existing ? "Edit Service" : "Add Service"}
      isLoading={testing || discovery.loading}
      actions={
        <ActionPanel>
          {testing ? (
            <Action title="Cancel Test" icon={Icon.Stop} onAction={stopTest} />
          ) : (
            <Action.SubmitForm title="Save Service" icon={Icon.Check} onSubmit={save} />
          )}
          {!testing && (
            <Action
              title="Test Connection"
              icon={Icon.Bolt}
              shortcut={{ modifiers: ["cmd"], key: "t" }}
              onAction={test}
            />
          )}
          <Action
            title="Refresh Models"
            icon={Icon.ArrowClockwise}
            shortcut={Keyboard.Shortcut.Common.Refresh}
            onAction={() => {
              // The model may have been pulled again with other capabilities.
              // A waiting test or save must keep its check.
              if (!testing && !saving.current) {
                checker.forget();
                setRefreshes((count) => count + 1);
              }
              discovery.refresh();
            }}
          />
          {onMakeDefault && (
            <Action title="Make Default" icon={Icon.Star} onAction={() => leave(onMakeDefault)} />
          )}
          {onImport && (
            <Action title="Import Configuration" icon={Icon.Download} onAction={() => leave(onImport)} />
          )}
          <Action title="Cancel" icon={Icon.XMarkCircle} onAction={() => leave(onCancel)} />
          {onDelete && (
            <Action
              title="Delete Service"
              icon={Icon.Trash}
              style={Action.Style.Destructive}
              shortcut={Keyboard.Shortcut.Common.Remove}
              onAction={() => leave(onDelete)}
            />
          )}
        </ActionPanel>
      }
    >
      {/* A saved service keeps its type, so choosing another one cannot overwrite it. */}
      {existing ? (
        <Form.Description title="Service" text={presets[draft.kind].title} />
      ) : (
        <Form.Dropdown
          id="kind"
          title="Service"
          value={draft.kind}
          onChange={(value) => {
            if (value !== draft.kind) change(choosePreset(draft, value as Kind));
          }}
        >
          {(Object.keys(presets) as Kind[]).map((kind) => (
            <Form.Dropdown.Item key={kind} value={kind} title={presets[kind].title} icon={icons[kind]} />
          ))}
        </Form.Dropdown>
      )}
      <Form.TextField
        id="name"
        title="Name"
        placeholder={fallback}
        value={draft.name}
        onChange={(name) => {
          if (name === draft.name) return;
          // A waiting save must not store the old name.
          edits.current++;
          setError("");
          // The name is not part of the request, so the test result stays.
          setDraft({ ...draft, name });
        }}
      />
      {duplicate && <Form.Description title="Duplicate Name" text={duplicate} />}
      <Form.TextField
        id="base"
        title="Base URL"
        value={draft.base}
        placeholder="http://localhost:8080/v1"
        info="The address up to the version or path prefix, without the operation such as /chat/completions."
        onChange={(base) => {
          if (base !== draft.base) change({ ...draft, base });
        }}
      />
      <Form.Description title="Request URL" text={endpointPreview(draft)} />
      <Form.Dropdown
        id="protocol"
        title="Protocol"
        value={draft.protocol}
        onChange={(value) => {
          const protocol = value as Draft["protocol"];
          if (protocol !== draft.protocol) change({ ...draft, protocol });
        }}
      >
        {protocolChoices(draft.kind, draft.protocol).map((protocol) => (
          <Form.Dropdown.Item key={protocol} value={protocol} title={protocolTitles[protocol]} />
        ))}
      </Form.Dropdown>
      {preset.auth === "optional" && (
        <Form.Dropdown
          id="auth"
          title="Authentication"
          value={draft.useKey ? "key" : "none"}
          onChange={(value) => {
            const useKey = value === "key";
            if (useKey !== draft.useKey) change({ ...draft, useKey });
          }}
        >
          <Form.Dropdown.Item value="none" title="None" />
          <Form.Dropdown.Item value="key" title="API Key" />
        </Form.Dropdown>
      )}
      {draft.useKey && (
        <Form.PasswordField
          id="apiKey"
          title="API Key"
          value={draft.apiKey}
          onChange={(apiKey) => {
            if (apiKey !== draft.apiKey) change(editKey(draft, apiKey));
          }}
        />
      )}
      {needsKeyConfirmation(draft) && (
        <Form.Checkbox
          id="confirmKey"
          title="Host Changed"
          label={`Send this API key to ${endpointHost(draft.base)}`}
          value={false}
          onChange={(confirmed) => {
            if (confirmed) change(confirmKey(draft));
          }}
        />
      )}
      <ModelFormFields
        // Remounting resets manual entry when the provider changes.
        key={draft.kind}
        discovery={discovery}
        value={draft.model}
        defaultModel={existing?.kind === draft.kind ? existing.model : undefined}
        onChange={(model) => {
          if (model !== draft.model) change({ ...draft, model });
        }}
      />
      <Form.Separator />
      <Form.Checkbox
        id="streaming"
        title="Advanced Settings"
        label="Streaming Response"
        info="Turn off to wait for the complete response. Testing uses the same mode."
        value={draft.streaming}
        onChange={(streaming) => {
          if (streaming !== draft.streaming) change({ ...draft, streaming });
        }}
      />
      {draft.kind !== "Custom" && (
        <Form.Dropdown
          id="thinking"
          title="Thinking Effort"
          info="None turns thinking off (Gemini: minimal). If the model rejects a level, pick another or Model Default."
          value={draft.thinking}
          onChange={(value) => {
            const thinking = value as Thinking;
            if (thinking !== draft.thinking) change({ ...draft, thinking });
          }}
        >
          <Form.Dropdown.Item value="none" title="None" />
          <Form.Dropdown.Item value="low" title="Low" />
          <Form.Dropdown.Item value="medium" title="Medium" />
          <Form.Dropdown.Item value="high" title="High" />
          <Form.Dropdown.Item value="default" title="Model Default" />
        </Form.Dropdown>
      )}
      <Form.Separator />
      <Form.Description
        title="Test Connection"
        text="⌘T generates one short reply with the current model and may incur usage."
      />
      <Form.Description title="Status" text={status} />
      {error && <Form.Description title="Check Settings" text={error} />}
    </Form>
  );
}

// Only shown while the address parses, which needsKeyConfirmation guarantees.
function endpointHost(base: string) {
  return new URL(base.trim()).host;
}
