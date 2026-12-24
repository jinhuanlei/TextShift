import { Action, ActionPanel, Color, Detail, Icon, Keyboard, List, useNavigation } from "@raycast/api";
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { listServices, resolve, State, StateResult } from "./accounts";
import { BackupView } from "./backup-view";
import { Command, defaults, Provider, Settings } from "./config";
import { ServiceError } from "./service";
import { ServiceForm } from "./service-form";
import { FormTest, reopenMessage, serviceInput, testResult, windowOutcome } from "./settings-model";
import {
  CommandForm,
  commandNames,
  DeleteService,
  fail,
  GlobalDefaultForm,
  PreferencesForm,
  safeMessage,
  ServiceEditor,
} from "./settings-views";
import { openCommand, readState, saveFirstService, saveService, setDefaultService } from "./storage";

type Props = {
  command: Command;
  existing?: Settings;
  onSave: (settings: Settings) => void;
  onCancel: () => void;
  onInvalidate: (message: string) => void;
  wasRunning?: boolean;
};

const restoredMessage = "Settings restored. Reopen the command to use them.";
const unreadMessage = "Settings could not be read. Reopen the command to continue.";

export function Setup({ command, existing, onSave, onCancel, onInvalidate, wasRunning }: Props) {
  const { push, pop } = useNavigation();
  const [saved, setSaved] = useState<StateResult>();
  const [importing, setImporting] = useState(false);
  const [restored, setRestored] = useState(false);
  // Fixed by the first readable state: no window yet and no service to manage.
  const initial = useRef<boolean | undefined>(undefined);
  // Set once the window has been told the result, so late reloads do nothing.
  const closed = useRef(false);
  const window = existing ? { command, settings: existing, wasRunning } : undefined;

  const reload = useCallback(async () => {
    const next = await readState();
    if (closed.current) return;
    if (initial.current === undefined && (next.status === "new" || next.status === "ready")) {
      initial.current = !existing && (next.status === "new" || !next.state.services.length);
    }
    setSaved(next);
  }, [existing]);
  useEffect(() => void reload(), [reload]);

  const open = (view: ReactNode) => push(view, () => void reload());

  async function finish() {
    if (closed.current) return;
    closed.current = true;
    const latest = await readState();
    if (latest.status !== "ready") {
      if (existing) onInvalidate(unreadMessage);
      else onCancel();
    } else if (existing) {
      const outcome = windowOutcome(latest.state, existing);
      if (outcome.status === "lost") onInvalidate(reopenMessage);
      else if (outcome.status === "changed") onSave(outcome.settings);
      else onCancel();
    } else if (resolve(latest.state, command).status === "ready") onInvalidate(reopenMessage);
    else onCancel();
  }

  function restore() {
    closed.current = true;
    setRestored(true);
    onInvalidate(restoredMessage);
  }

  const importBackup = () =>
    open(
      <BackupView
        mode="import"
        onRestored={() => {
          pop();
          restore();
        }}
        onCancel={pop}
      />,
    );

  // The first service of an empty configuration, shown without any list in front of it.
  async function addFirst(provider: Provider, test: FormTest) {
    try {
      const input = serviceInput(provider);
      const options = { test: testResult(test) };
      if (saved?.status === "new") await saveFirstService(input, defaults, options);
      else await saveService(input, options);
    } catch (error) {
      throw new ServiceError(safeMessage(error));
    }
    if (initial.current) {
      const opened = await openCommand(command);
      if (opened.status === "ready") {
        closed.current = true;
        onSave(opened.settings);
        return;
      }
    }
    await reload();
  }

  if (restored) return <Detail markdown={restoredMessage} />;
  if (!saved) return <Detail isLoading />;

  if (saved.status === "invalid" || saved.status === "unavailable") {
    return (
      <Detail
        navigationTitle="TextShift Settings"
        markdown={
          saved.status === "invalid"
            ? "## Damaged settings\n\nYour saved settings could not be validated. No changes were made. Import a backup to replace them."
            : "## Unable to read settings\n\nYour settings have not been overwritten. Try again."
        }
        actions={
          <ActionPanel>
            <Action title="Retry" icon={Icon.ArrowClockwise} onAction={reload} />
            {saved.status === "invalid" && (
              <Action title="Import Configuration" icon={Icon.Download} onAction={importBackup} />
            )}
            <Action title="Close" icon={Icon.XMarkCircle} onAction={finish} />
          </ActionPanel>
        }
      />
    );
  }

  const state = "state" in saved ? saved.state : undefined;
  if (!state?.services.length) {
    // Replaces the form instead of covering it, so its model loading and tests stop.
    return importing ? (
      <BackupView mode="import" onRestored={restore} onCancel={() => setImporting(false)} />
    ) : (
      <ServiceForm
        onSave={addFirst}
        onCancel={() => void (initial.current ? onCancel() : finish())}
        onImport={() => setImporting(true)}
      />
    );
  }

  return manage(state);

  function manage(state: State) {
    const { services, damaged } = listServices(state);
    const resolved = resolve(state, command);
    const lost = existing && windowOutcome(state, existing).status === "lost";
    const add = () => open(<ServiceEditor state={state} window={window} />);
    const remove = (id: string) =>
      open(<DeleteService state={state} serviceId={id} window={window} onDone={pop} onCancel={pop} />);

    const common = (
      <ActionPanel.Section>
        <Action title="Add Service" icon={Icon.Plus} shortcut={Keyboard.Shortcut.Common.New} onAction={add} />
        <Action title="Import Configuration" icon={Icon.Download} onAction={importBackup} />
        <Action
          title="Export Configuration"
          icon={Icon.Upload}
          onAction={() => open(<BackupView mode="export" onRestored={pop} onCancel={pop} />)}
        />
        <Action title="Close Settings" icon={Icon.XMarkCircle} onAction={finish} />
      </ActionPanel.Section>
    );

    const setting = (title: string, value: string, icon: Icon, view: ReactNode) => (
      <List.Item
        key={title}
        id={title}
        title={title}
        icon={icon}
        accessories={[{ text: value }]}
        actions={
          <ActionPanel>
            <Action title={`Change ${title}`} icon={icon} onAction={() => open(view)} />
            {common}
          </ActionPanel>
        }
      />
    );

    const assignment = (name: Command) => {
      const ref = state.commands[name];
      const result = resolve(state, name);
      if (result.status !== "ready") return "Needs setup";
      const use = `${result.service.name} · ${result.provider.model}`;
      return ref.mode === "inherit" ? `Inherit: ${use}` : use;
    };

    return (
      <List navigationTitle="TextShift Settings" searchBarPlaceholder="Search settings…">
        {(lost || resolved.status !== "ready") && (
          <List.Section title="Attention">
            <List.Item
              id="attention"
              icon={{ source: Icon.Warning, tintColor: Color.Orange }}
              title={
                lost
                  ? "This window's service changed or was removed"
                  : `${commandNames[command]} needs a service`
              }
              subtitle={lost ? "Close settings and reopen the command" : "Assign one below"}
              actions={<ActionPanel>{common}</ActionPanel>}
            />
          </List.Section>
        )}
        <List.Section title="Services">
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
                  <Action
                    title="Delete Service"
                    icon={Icon.Trash}
                    style={Action.Style.Destructive}
                    shortcut={Keyboard.Shortcut.Common.Remove}
                    onAction={() => remove(service.id)}
                  />
                  {common}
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
                  {common}
                </ActionPanel>
              }
            />
          ))}
        </List.Section>
        <List.Section title="Defaults">
          {setting(
            "Global Default",
            services.find((s) => s.id === state.global)?.name ?? "Needs setup",
            Icon.Star,
            <GlobalDefaultForm state={state} />,
          )}
          {(["translate", "polish"] as const).map((name) =>
            setting(
              `${commandNames[name]} Service`,
              assignment(name),
              Icon.Switch,
              <CommandForm state={state} command={name} />,
            ),
          )}
        </List.Section>
        <List.Section title="General">
          {setting(
            "Preferences",
            `${state.preferences.primary} ⇄ ${state.preferences.secondary}`,
            Icon.Gear,
            <PreferencesForm state={state} />,
          )}
        </List.Section>
      </List>
    );
  }
}
