import {
  Action,
  ActionPanel,
  Alert,
  confirmAlert,
  Detail,
  Form,
  Icon,
  Keyboard,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { Command, Settings } from "./config";
import {
  builtins,
  Library,
  nameError,
  newPreset,
  placeholder,
  Preset,
  removePreset,
  savePreset,
  templateError,
  variables,
} from "./presets";
import { Languages, messages, usesLanguage } from "./prompts";
import { commandNames } from "./settings-views";

type Change = (library: Library) => Library;

type Props = {
  command: Command;
  settings: Pick<Settings, "primary" | "secondary" | "presets">;
  languages?: Languages;
  save: (change: Change) => Promise<void>;
  // A command window switches its own preset. Without one, the choice is only saved.
  select?: (id: string) => void;
};

export function PresetManager({ command, settings, languages, save, select }: Props) {
  const { push, pop } = useNavigation();
  const library = settings.presets[command];
  const { items, selected } = library;
  const originals = builtins[command];
  const missing = originals.filter((p) => !items.some((item) => item.id === p.id));
  const saving = useRef(false);

  async function commit(change: Change) {
    if (saving.current) return false;
    saving.current = true;
    try {
      await save(change);
      return true;
    } catch {
      await showToast({
        style: Toast.Style.Failure,
        title: "Could not save presets",
        message: "Check the name and settings, then retry.",
      });
      return false;
    } finally {
      saving.current = false;
    }
  }

  function edit(initial: Preset) {
    push(
      <PresetEditor
        command={command}
        settings={settings}
        languages={languages}
        initial={initial}
        save={(preset) => commit((library) => savePreset(library, preset))}
      />,
    );
  }

  async function remove(item: Preset) {
    if (
      await confirmAlert({
        title: `Delete “${item.name}”?`,
        message: item.id === selected ? `${commandNames[command]} will return to General.` : undefined,
        primaryAction: { title: "Delete", style: Alert.ActionStyle.Destructive },
      })
    )
      await commit((library) => removePreset(library, item.id));
  }

  async function use(id: string) {
    if (select) select(id);
    else if (!(await commit((library) => ({ ...library, selected: id })))) return;
    pop();
  }

  async function restore(original: Preset, reset = false) {
    if (
      reset &&
      !(await confirmAlert({
        title: `Reset “${original.name}”?`,
        message: "Replace both prompts and the name with the built-in defaults.",
        primaryAction: { title: "Reset", style: Alert.ActionStyle.Destructive },
      }))
    )
      return;
    const error = nameError(library, original);
    if (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: `Rename the other “${original.name}” preset first.`,
      });
      return;
    }
    if (await commit((library) => savePreset(library, original)))
      await showToast({ style: Toast.Style.Success, title: "Preset restored" });
  }

  const create = (
    <Action
      title="New Preset"
      icon={Icon.Plus}
      shortcut={Keyboard.Shortcut.Common.New}
      onAction={() => edit(newPreset())}
    />
  );
  return (
    <List
      navigationTitle={command === "polish" ? "Polish Presets" : "Translate Presets"}
      searchBarPlaceholder="Search presets…"
    >
      <List.EmptyView title="No Matching Presets" actions={<ActionPanel>{create}</ActionPanel>} />
      {items.map((item) => {
        const original = originals.find((p) => p.id === item.id);
        const current = selected === item.id;
        return (
          <List.Item
            key={item.id}
            id={item.id}
            title={item.name}
            icon={current ? Icon.CheckCircle : Icon.Circle}
            accessories={[{ text: current ? "In use" : original ? "Built-in" : "Custom" }]}
            actions={
              <ActionPanel>
                <Action title="Edit Preset" icon={Icon.Pencil} onAction={() => edit(item)} />
                {!current && (
                  <Action
                    title="Use Preset"
                    icon={Icon.CheckCircle}
                    shortcut={{ modifiers: ["cmd"], key: "return" }}
                    onAction={() => use(item.id)}
                  />
                )}
                {create}
                <Action
                  title="Duplicate Preset"
                  icon={Icon.Duplicate}
                  shortcut={Keyboard.Shortcut.Common.Duplicate}
                  onAction={() => edit(newPreset(item))}
                />
                {original && (
                  <Action
                    title="Reset Preset"
                    icon={Icon.ArrowCounterClockwise}
                    onAction={() => restore(original, true)}
                  />
                )}
                {missing.length > 0 && (
                  <ActionPanel.Submenu title="Restore Deleted Preset" icon={Icon.ArrowCounterClockwise}>
                    {missing.map((p) => (
                      <Action key={p.id} title={p.name} onAction={() => restore(p)} />
                    ))}
                  </ActionPanel.Submenu>
                )}
                {item.id !== "general" && (
                  <Action
                    title="Delete Preset"
                    icon={Icon.Trash}
                    style={Action.Style.Destructive}
                    shortcut={Keyboard.Shortcut.Common.Remove}
                    onAction={() => remove(item)}
                  />
                )}
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}

// A longer fence keeps code inside the local preview inert, including nested Markdown.
function codeBlock(text: string) {
  const fence = "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

type EditorProps = Pick<Props, "command" | "settings" | "languages"> & {
  initial: Preset;
  save: (item: Preset) => Promise<boolean>;
};

function PresetEditor({ command, settings, languages, initial, save }: EditorProps) {
  const { push, pop } = useNavigation();
  const [preset, setPreset] = useState(initial);
  const [sample, setSample] = useState("We fixed the issue in parseURL() yesterday.");
  const [validate, setValidate] = useState(false);
  const [busy, setBusy] = useState(false);
  const library = settings.presets[command];
  const editing = library.items.some((p) => p.id === initial.id);
  const system = useRef<Form.TextArea>(null);
  const user = useRef<Form.TextArea>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const nameIssue = nameError(library, preset);
  const systemIssue = templateError(preset.system);
  const userIssue = templateError(preset.user, true);

  function preview() {
    setValidate(true);
    if (systemIssue || userIssue) return;
    const [instructions, input] = messages(command, settings, sample, languages, preset);
    push(
      <Detail
        navigationTitle="Local Prompt Preview"
        markdown={`## System Prompt\n\n${codeBlock(instructions.content)}\n\n## User Prompt\n\n${codeBlock(input.content)}`}
      />,
    );
  }

  async function submit() {
    setValidate(true);
    if (nameIssue || systemIssue || userIssue || busy) return;
    setBusy(true);
    const saved = await save(preset);
    // Esc during a save already popped this form. A second pop would close the manager.
    if (!mounted.current) return;
    if (saved) pop();
    else setBusy(false);
  }

  function insertMenu(field: "system" | "user") {
    return (
      <ActionPanel.Submenu
        title={field === "system" ? "Append Variable to System Prompt" : "Append Variable to User Prompt"}
        icon={Icon.TextCursor}
      >
        {variables.map((key) => (
          <Action
            key={key}
            title={placeholder(key)}
            onAction={() => {
              setPreset((current) => ({ ...current, [field]: current[field] + placeholder(key) }));
              (field === "system" ? system : user).current?.focus();
            }}
          />
        ))}
      </ActionPanel.Submenu>
    );
  }

  return (
    <Form
      navigationTitle={editing ? "Edit Preset" : "New Preset"}
      isLoading={busy}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Save Preset" onSubmit={submit} />
          <Action
            title="Preview Prompts"
            icon={Icon.Eye}
            shortcut={{ modifiers: ["cmd", "shift"], key: "p" }}
            onAction={preview}
          />
          {insertMenu("system")}
          {insertMenu("user")}
        </ActionPanel>
      }
    >
      <Form.TextField
        id="name"
        title="Name"
        value={preset.name}
        placeholder="Preset name"
        error={validate ? nameIssue : undefined}
        onChange={(name) => setPreset((p) => ({ ...p, name }))}
      />
      <Form.TextArea
        ref={system}
        id="system"
        title="System Prompt"
        value={preset.system}
        placeholder="Describe how the model should respond."
        error={validate ? systemIssue : undefined}
        onChange={(system) => setPreset((p) => ({ ...p, system }))}
      />
      <Form.TextArea
        ref={user}
        id="user"
        title="User Prompt"
        value={preset.user}
        error={validate ? userIssue : undefined}
        onChange={(user) => setPreset((p) => ({ ...p, user }))}
      />
      {command === "translate" && !usesLanguage(preset, "target") && (
        <Form.Description text="This preset sets its own target. Add {{targetLanguage}} or {{targetLanguageCode}} to enable the target picker." />
      )}
      <Form.TextArea id="sample" title="Sample Input" value={sample} onChange={setSample} />
      <Form.Description text="⇧⌘P previews both prompts locally. Use ⌘K to append variables. Sample input is never saved or sent." />
    </Form>
  );
}
