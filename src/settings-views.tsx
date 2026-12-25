// Views pushed from the Settings root. Each one saves through storage and pops itself; the root
// re-reads on pop, and only the root reports back to the command window.
import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  Form,
  Icon,
  Keyboard,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { ReactNode, useRef, useState } from "react";
import {
  commandRefSchema,
  deletionImpact,
  DeleteChoice,
  findService,
  listServices,
  Service,
  State,
} from "./accounts";
import type { Command, Provider, Settings } from "./config";
import { trimHistory } from "./history";
import { clearModelCache } from "./model-cache";
import { ModelFormFields, useModelDiscovery } from "./model-picker";
import { ServiceError } from "./service";
import { ServiceForm } from "./service-form";
import { FormTest, formTest, impactLines, serviceInput, testResult } from "./settings-model";
import {
  deleteService,
  readState,
  savePreferences,
  saveService,
  setCommandService,
  setDefaultService,
} from "./storage";

export type WindowInfo = { command: Command; settings: Settings; wasRunning?: boolean };

// Only our own messages are shown, since other errors could quote stored values.
export const safeMessage = (error: unknown) =>
  error instanceof ServiceError ? error.message : "Try again. Nothing was confirmed as saved.";

export const fail = (title: string, error: unknown) =>
  showToast({ style: Toast.Style.Failure, title, message: safeMessage(error) });

// One write at a time, so a double submit cannot save twice.
function useOnce() {
  const busy = useRef(false);
  return async (title: string, task: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    try {
      await task();
    } catch (error) {
      await fail(title, error);
    } finally {
      busy.current = false;
    }
  };
}

type EditorProps = {
  state: State;
  // Leave out to add a service. A damaged record only has its id.
  service?: Service;
  repairId?: string;
  window?: WindowInfo;
};

export function ServiceEditor({ state, service, repairId, window }: EditorProps) {
  const { pop } = useNavigation();
  const [deleting, setDeleting] = useState(false);
  const names = listServices(state)
    .services.filter((other) => other.id !== service?.id)
    .map((other) => other.name);

  async function save(provider: Provider, test: FormTest) {
    try {
      const input = serviceInput(provider, service ?? (repairId ? { id: repairId } : undefined));
      // ServiceForm only saves after the user confirmed the key for the current host.
      await saveService(input, { confirmKeyForNewHost: true, test: testResult(test) });
    } catch (error) {
      // The form shows this message and keeps the input.
      throw new ServiceError(safeMessage(error));
    }
    pop();
  }

  if (deleting && service) {
    return (
      <DeleteService
        state={state}
        serviceId={service.id}
        window={window}
        onDone={pop}
        onCancel={() => setDeleting(false)}
      />
    );
  }
  return (
    <ServiceForm
      existing={service}
      names={names}
      initialTest={service ? formTest(state, service.id, service.model) : undefined}
      onSave={save}
      onCancel={pop}
      onDelete={service ? () => setDeleting(true) : undefined}
      onMakeDefault={
        service
          ? () =>
              void setDefaultService(service.id).then(
                () => showToast({ style: Toast.Style.Success, title: "Global default updated" }),
                (error) => fail("Could not set the default", error),
              )
          : undefined
      }
    />
  );
}

// Only what is configured. A pushed view gets no new props, so it re-reads storage itself.
export function ServiceList({ state: opened, window }: { state: State; window?: WindowInfo }) {
  const { push, pop } = useNavigation();
  const [state, setState] = useState(opened);
  const { services, damaged } = listServices(state);

  async function reload() {
    const next = await readState();
    if (next.status === "ready") setState(next.state);
  }
  const open = (view: ReactNode) => push(view, () => void reload());
  const add = () => open(<ServiceEditor state={state} window={window} />);
  const remove = (id: string) =>
    open(<DeleteService state={state} serviceId={id} window={window} onDone={pop} onCancel={pop} />);

  const addAction = (
    <Action title="Add Service" icon={Icon.Plus} shortcut={Keyboard.Shortcut.Common.New} onAction={add} />
  );

  return (
    <List navigationTitle="Configured Services" searchBarPlaceholder="Search services…">
      <List.Section title="Configured">
        {services.map((service) => (
          <List.Item
            key={service.id}
            id={service.id}
            icon={Icon.Network}
            title={service.name}
            subtitle={service.model}
            accessories={[
              ...(state.global === service.id ? [{ tag: "Default" }] : []),
              ...(state.tests[service.id]?.[service.model]?.status === "failed"
                ? [{ tag: { value: "Test failed", color: Color.Red } }]
                : []),
            ]}
            actions={
              <ActionPanel>
                <Action
                  title="Edit Service"
                  icon={Icon.Pencil}
                  onAction={() => open(<ServiceEditor state={state} service={service} window={window} />)}
                />
                <Action
                  title="Set as Global Default"
                  icon={Icon.Star}
                  onAction={() =>
                    void setDefaultService(service.id).then(reload, (error) =>
                      fail("Could not set the default", error),
                    )
                  }
                />
                {addAction}
                <Action
                  title="Delete Service"
                  icon={Icon.Trash}
                  style={Action.Style.Destructive}
                  shortcut={Keyboard.Shortcut.Common.Remove}
                  onAction={() => remove(service.id)}
                />
              </ActionPanel>
            }
          />
        ))}
        {damaged.map((record, index) => (
          <List.Item
            key={record.id ?? index}
            id={record.id ?? `damaged-${index}`}
            icon={{ source: Icon.Warning, tintColor: Color.Red }}
            title={record.name ?? "Unnamed service"}
            subtitle={record.id ? "Damaged: repair or delete" : "Damaged: import a backup to replace it"}
            actions={
              <ActionPanel>
                {record.id && (
                  <>
                    <Action
                      title="Repair Service"
                      icon={Icon.Hammer}
                      onAction={() =>
                        open(<ServiceEditor state={state} repairId={record.id} window={window} />)
                      }
                    />
                    <Action
                      title="Delete Service"
                      icon={Icon.Trash}
                      style={Action.Style.Destructive}
                      onAction={() => remove(record.id!)}
                    />
                  </>
                )}
                {addAction}
              </ActionPanel>
            }
          />
        ))}
      </List.Section>
      <List.Section title="New">
        <List.Item
          id="add"
          title="Add Service…"
          icon={Icon.Plus}
          actions={<ActionPanel>{addAction}</ActionPanel>}
        />
      </List.Section>
    </List>
  );
}

// The model follows the service default until one is picked here.
function ServiceModel({
  service,
  value,
  onChange,
}: {
  service: Service;
  value: string;
  onChange: (model: string) => void;
}) {
  const discovery = useModelDiscovery(service, { saved: service });
  return (
    <>
      <ModelFormFields discovery={discovery} value={value} onChange={onChange} defaultModel={service.model} />
      <Form.Description text={`Leave the model unselected to use the service default (${service.model}).`} />
    </>
  );
}

type DeleteProps = {
  state: State;
  serviceId: string;
  window?: WindowInfo;
  onDone: () => void;
  onCancel: () => void;
};

const clearChoice = "clear";

export function DeleteService({ state: opened, serviceId, window, onDone, onCancel }: DeleteProps) {
  const [state, setState] = useState(opened);
  const [replacementId, setReplacement] = useState(clearChoice);
  const [model, setModel] = useState("");
  const once = useOnce();
  const others = listServices(state).services.filter((service) => service.id !== serviceId);
  const replacement = others.find((service) => service.id === replacementId);
  const choice: DeleteChoice = replacement
    ? { action: "replace", serviceId: replacement.id, ...(model ? { model } : {}) }
    : { action: "clear" };
  const exists = state.services.some((record) => (record as { id?: unknown } | null)?.id === serviceId);
  const name = findService(state, serviceId)?.name ?? "damaged service";
  const impact = exists ? deletionImpact(state, serviceId, choice) : undefined;
  const lines = impact ? impactLines(state, impact, window) : ["This service no longer exists."];

  async function retryCache(toast: Toast) {
    try {
      await clearModelCache(serviceId);
      toast.style = Toast.Style.Success;
      toast.title = "Model cache cleared";
      toast.primaryAction = undefined;
    } catch {
      toast.title = "Could not clear the model cache";
    }
  }

  const remove = () =>
    once("Could not delete the service", async () => {
      if (!impact) return;
      const confirmed = await confirmAlert({
        title: `Delete “${name}”?`,
        message: lines.join("\n"),
        primaryAction: { title: "Delete Service", style: Alert.ActionStyle.Destructive },
      });
      if (!confirmed) return;
      let cacheCleared;
      try {
        ({ cacheCleared } = await deleteService(impact));
      } catch (error) {
        // Show what is stored now, so the next attempt confirms a current preview.
        const saved = await readState();
        if (saved.status === "ready") setState(saved.state);
        throw error;
      }
      if (cacheCleared) await showToast({ style: Toast.Style.Success, title: "Service deleted" });
      else {
        await showToast({
          style: Toast.Style.Failure,
          title: "Service deleted, model cache kept",
          primaryAction: { title: "Retry Clearing Cache", onAction: (toast) => void retryCache(toast) },
        });
      }
      onDone();
    });

  return (
    <Form
      navigationTitle={`Delete ${name}`}
      actions={
        <ActionPanel>
          {impact && <Action.SubmitForm title="Delete Service…" icon={Icon.Trash} onSubmit={remove} />}
          <Action title="Cancel" icon={Icon.XMarkCircle} onAction={onCancel} />
        </ActionPanel>
      }
    >
      <Form.Dropdown
        id="replacement"
        title="References"
        value={replacement?.id ?? clearChoice}
        onChange={(value) => {
          if (value === replacementId) return;
          setReplacement(value);
          setModel("");
        }}
      >
        <Form.Dropdown.Item value={clearChoice} title="Clear (needs setup)" />
        {others.map((service) => (
          <Form.Dropdown.Item key={service.id} value={service.id} title={`Replace with ${service.name}`} />
        ))}
      </Form.Dropdown>
      {replacement && (
        <ServiceModel key={replacement.id} service={replacement} value={model} onChange={setModel} />
      )}
      <Form.Description title="Impact" text={lines.join("\n")} />
    </Form>
  );
}

export function GlobalDefaultForm({ state }: { state: State }) {
  const { pop } = useNavigation();
  const { services } = listServices(state);
  const [id, setId] = useState(services.find((s) => s.id === state.global)?.id ?? "");
  const once = useOnce();
  return (
    <Form
      navigationTitle="Global Default"
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Save Default"
            onSubmit={() =>
              once("Could not save the default", async () => {
                await setDefaultService(id || null);
                pop();
              })
            }
          />
        </ActionPanel>
      }
    >
      <Form.Dropdown id="global" title="Service" value={id} onChange={setId}>
        <Form.Dropdown.Item value="" title="None (needs setup)" />
        {services.map((service) => (
          <Form.Dropdown.Item key={service.id} value={service.id} title={service.name} />
        ))}
      </Form.Dropdown>
      <Form.Description text="Applies the next time you open a command." />
    </Form>
  );
}

export const commandNames: Record<Command, string> = { translate: "Translate", polish: "Polish" };

export function CommandForm({ state, command }: { state: State; command: Command }) {
  const { pop } = useNavigation();
  const { services } = listServices(state);
  const ref = state.commands[command];
  const current = ref.mode === "service" ? services.find((s) => s.id === ref.serviceId) : undefined;
  const [choice, setChoice] = useState(ref.mode === "inherit" ? "inherit" : (current?.id ?? "setup"));
  const [model, setModel] = useState(ref.mode === "service" && current ? (ref.model ?? "") : "");
  const once = useOnce();
  const service = services.find((s) => s.id === choice);
  return (
    <Form
      navigationTitle={`${commandNames[command]} Service`}
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Save"
            onSubmit={() =>
              once("Could not save the assignment", async () => {
                const next = service
                  ? { mode: "service", serviceId: service.id, ...(model ? { model } : {}) }
                  : { mode: choice };
                await setCommandService(command, commandRefSchema.parse(next));
                pop();
              })
            }
          />
        </ActionPanel>
      }
    >
      <Form.Dropdown
        id="service"
        title="Service"
        value={choice}
        onChange={(value) => {
          if (value === choice) return;
          setChoice(value);
          setModel("");
        }}
      >
        <Form.Dropdown.Item value="inherit" title="Inherit Global Default" />
        <Form.Dropdown.Item value="setup" title="Needs Setup" />
        {services.map((s) => (
          <Form.Dropdown.Item key={s.id} value={s.id} title={s.name} />
        ))}
      </Form.Dropdown>
      {service && <ServiceModel key={service.id} service={service} value={model} onChange={setModel} />}
      <Form.Description text="Applies the next time you open the command." />
    </Form>
  );
}

export function PreferencesForm({ state }: { state: State }) {
  const { pop } = useNavigation();
  const stored = state.preferences;
  const [autoLoad, setAutoLoad] = useState(stored.autoLoad);
  const [primary, setPrimary] = useState(stored.primary);
  const [secondary, setSecondary] = useState(stored.secondary);
  const [autoCopy, setAutoCopy] = useState(stored.autoCopy);
  const [saveHistory, setSaveHistory] = useState(stored.saveHistory);
  const [historyLimit, setHistoryLimit] = useState(String(stored.historyLimit));
  const [error, setError] = useState("");
  const once = useOnce();

  const save = () =>
    once("Could not save preferences", async () => {
      const first = primary.trim();
      const second = secondary.trim();
      if (!first || !second || first.toLowerCase() === second.toLowerCase()) {
        setError("Enter two different language names in English.");
        return;
      }
      const limit = Number(historyLimit.trim());
      if (!/^\d+$/.test(historyLimit.trim()) || !Number.isSafeInteger(limit) || limit < 1) {
        setError("Enter the history limit as a positive whole number.");
        return;
      }
      await savePreferences({
        autoLoad,
        primary: first,
        secondary: second,
        autoCopy,
        saveHistory,
        historyLimit: limit,
      });
      // Preferences are already stored, so a trim failure must not be reported as a failed save.
      try {
        await trimHistory(limit);
        await showToast({ style: Toast.Style.Success, title: "Preferences saved" });
      } catch (e) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Settings saved, history not trimmed",
          message: e instanceof Error ? e.message : "Save Settings again to retry.",
        });
      }
      pop();
    });

  return (
    <Form
      navigationTitle="Preferences"
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Save Settings" onSubmit={save} />
        </ActionPanel>
      }
    >
      <Form.Checkbox
        id="autoLoad"
        title="Input"
        label="Auto-load selected text"
        value={autoLoad}
        onChange={setAutoLoad}
      />
      <Form.TextField id="primary" title="Primary Language" value={primary} onChange={setPrimary} />
      <Form.TextField id="secondary" title="Second Language" value={secondary} onChange={setSecondary} />
      <Form.Description text="Use English language names." />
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
      {error && <Form.Description title="Check Settings" text={error} />}
    </Form>
  );
}
