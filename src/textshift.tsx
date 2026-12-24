import {
  Action,
  ActionPanel,
  Clipboard,
  closeMainWindow,
  Color,
  Detail,
  getFrontmostApplication,
  environment,
  Icon,
  Keyboard,
  List,
  PopToRootType,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Command, Settings } from "./config";
import { copyFailed, effects, onCompletion } from "./effects";
import { HistoryView } from "./history-view";
import { plain } from "./markdown";
import { activePreset } from "./presets";
import { auto, directionLabel, languages, Languages, usesLanguage } from "./prompts";
import { PresetManager } from "./preset-manager";
import { Session } from "./session";
import { readSelectedText } from "./native-selection";
import { canReplace, captureSelection, replaceSelection, Selection } from "./selection";
import { checkedGeneration, readSettings, sameProvider, updateLibrary, clearFailedTest } from "./storage";
import { Setup } from "./setup";

const close = () => closeMainWindow({ clearRootSearch: true, popToRootType: PopToRootType.Immediate });
const failure = (title: string) => showToast({ style: Toast.Style.Failure, title });

const readSelection = (enabled = true) =>
  captureSelection(
    enabled,
    (appPath) => readSelectedText(environment.assetsPath, appPath),
    async () => (await getFrontmostApplication()).path,
  );

type Screen =
  | { status: "loading" | "invalid" | "unavailable" }
  | { status: "new"; selection: Selection }
  | { status: "ready"; session: Session; selection: Selection };

const openSession = (command: Command, settings: Settings, source: string) =>
  new Session(command, settings, source, checkedGeneration, onCompletion);

export function TextShift({ command }: { command: Command }) {
  const [screen, setScreen] = useState<Screen>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function open() {
      setScreen({ status: "loading" });
      const data = await readSettings();
      if (cancelled) return;
      if (data.status !== "new" && data.status !== "ready") {
        setScreen(data);
        return;
      }
      const selection = await readSelection(data.status === "new" || data.settings.autoLoad);
      if (cancelled) return;
      if (data.status === "new") setScreen({ status: "new", selection });
      else
        setScreen({
          status: "ready",
          selection,
          session: openSession(command, data.settings, selection.text),
        });
    }
    void open();
    return () => {
      cancelled = true;
    };
  }, [command, attempt]);

  if (screen.status === "loading") return <Detail isLoading />;
  if (screen.status === "new")
    return (
      <Setup
        onCancel={close}
        onSave={(settings) => {
          setScreen({
            status: "ready",
            selection: screen.selection,
            session: openSession(command, settings, screen.selection.text),
          });
        }}
      />
    );
  if (screen.status === "ready") return <Workspace session={screen.session} selection={screen.selection} />;
  return (
    <Detail
      markdown={
        screen.status === "invalid"
          ? "## Invalid settings\n\nYour saved settings could not be validated. No changes were made."
          : "## Unable to read settings\n\nYour settings have not been overwritten. Try again."
      }
      actions={
        <ActionPanel>
          <Action title="Retry" icon={Icon.ArrowClockwise} onAction={() => setAttempt((n) => n + 1)} />
        </ActionPanel>
      }
    />
  );
}

const languageLabel = { source: "Translate From", target: "Translate To" };

// A pushed view keeps the language list out of the workspace's per-fragment renders.
function LanguagePicker({ session, side }: { session: Session; side: keyof Languages }) {
  const { pop } = useNavigation();
  const current = useSyncExternalStore(session.subscribe, () => session.snapshot().languages[side]);
  const [options] = useState(() => {
    const { primary, secondary } = session.snapshot().settings;
    const preferred = [primary.toLowerCase(), secondary.toLowerCase()];
    const rank = (name: string) => {
      const index = preferred.indexOf(name.toLowerCase());
      return index < 0 ? preferred.length : index;
    };
    return [
      auto,
      ...[...languages].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name)),
    ];
  });
  return (
    <List navigationTitle={languageLabel[side]} searchBarPlaceholder="Search languages or codes…">
      {options.map((item) => {
        const selected = item.code === current.code;
        const name = item.code === "auto" ? "Auto" : item.name;
        return (
          <List.Item
            key={item.code}
            id={item.code}
            title={name}
            keywords={[item.code]}
            icon={selected ? Icon.CheckCircle : Icon.Circle}
            accessories={selected ? [{ text: "Current" }] : []}
            actions={
              <ActionPanel>
                <Action
                  title={`Select ${name}`}
                  icon={Icon.CheckCircle}
                  onAction={() => {
                    session.changeLanguage(side, item);
                    pop();
                  }}
                />
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}

function Workspace({ session, selection }: { session: Session; selection: Selection }) {
  const { push, pop } = useNavigation();
  const view = useSyncExternalStore(session.subscribe, session.snapshot);
  const { source, status, result, settings, error } = view;
  const polishing = session.command === "polish";
  const title = polishing ? "Polish" : "Translate";
  const running = status === "running";
  const [locked, setLocked] = useState(false);
  const outputBusy = useRef(false);
  const lastFailed = useRef(settings.failedTest);
  useEffect(() => {
    const unmount = session.mount();
    return () => {
      outputBusy.current = false;
      unmount();
    };
  }, [session]);

  useEffect(() => {
    // A failed test can also be saved from Settings while this window stays open.
    if (settings.failedTest) lastFailed.current = settings.failedTest;
    if (status === "complete" && lastFailed.current) {
      lastFailed.current = undefined;
      void clearFailedTest(settings.provider).catch(() => failure("Could not save connection status"));
    }
  }, [status, settings.failedTest, settings.provider]);

  const library = settings.presets[session.command];
  const preset = activePreset(library);

  function selectPreset(id: string) {
    if (locked || outputBusy.current || id === session.library.selected) return;
    session.selectPreset(id);
    if (session.library.selected !== id) return;
    void updateLibrary(settings.provider, session.command, (saved) => ({ ...saved, selected: id })).catch(
      () => failure("Could not remember this preset. Reopen the command to check your settings."),
    );
  }

  function languageAction(side: keyof Languages) {
    if (polishing || locked || !usesLanguage(preset, side)) return null;
    const current = view.languages[side];
    return (
      <Action
        title={languageLabel[side] + " · " + (current.code === "auto" ? "Auto" : current.name)}
        shortcut={{ modifiers: side === "target" ? ["cmd"] : ["cmd", "shift"], key: "t" }}
        icon={Icon.Globe}
        onAction={() => push(<LanguagePicker session={session} side={side} />)}
      />
    );
  }

  function configure() {
    if (outputBusy.current) return;
    session.cancel();
    push(
      <Setup
        existing={session.snapshot().settings}
        onCancel={pop}
        onSave={(next) => {
          const changed = !sameProvider(settings.provider, next.provider);
          setLocked(changed);
          if (!changed) session.applyPreferences(next);
          pop();
          void showToast({
            style: Toast.Style.Success,
            title: "Settings saved",
            message: changed ? `Reopen ${title} to use ${next.provider.model}.` : undefined,
          });
        }}
      />,
    );
  }

  const replaceByDefault = canReplace(selection, view);

  async function submitOrCopy() {
    const current = session.snapshot();
    if (current !== view || current.status === "running" || outputBusy.current) return;
    if (current.status === "complete") {
      outputBusy.current = true;
      // A harmless settings patch keeps the result, so the copy and its retry compare content.
      const isCurrent = () => {
        const { status, source, result } = session.snapshot();
        return status === "complete" && source === current.source && result === current.result;
      };
      try {
        await effects.copy(current.result, isCurrent);
        await effects.settled();
        if (session.snapshot() === current) await close();
      } catch {
        await copyFailed(
          current.result,
          isCurrent,
          replaceByDefault ? "Copy failed. Press ⌘Enter to retry." : "Copy failed. Press Enter to retry.",
        );
      } finally {
        outputBusy.current = false;
      }
    } else if (!locked) {
      if (!current.source.trim()) {
        await failure("Enter some text first");
        return;
      }
      await session.submit();
    }
  }

  async function replace() {
    if (outputBusy.current) return;
    outputBusy.current = true;
    try {
      // A pending automatic copy must not interleave with the paste.
      await effects.settled();
      const outcome = await replaceSelection(
        selection,
        view,
        readSelection,
        () => outputBusy.current && session.snapshot() === view,
        (text) => Clipboard.paste(text, { closeMainWindow: false }),
      );
      if (outcome === "changed") {
        await failure("Could not verify the original selection. Press ⌘Enter to copy.");
      } else if (outcome === "pasted" && session.snapshot() === view) {
        await close();
      }
    } catch {
      await failure("Could not replace the selection. Press ⌘Enter to copy.");
    } finally {
      outputBusy.current = false;
    }
  }

  const actions = (
    <ActionPanel>
      {replaceByDefault && <Action title="Replace Selected Text" icon={Icon.Replace} onAction={replace} />}
      {locked && status !== "complete" ? (
        <Action title="Close" onAction={close} />
      ) : (
        <Action
          title={
            status === "complete"
              ? "Copy Result"
              : running
                ? "Generating…"
                : status === "error"
                  ? "Retry"
                  : title
          }
          icon={status === "complete" ? Icon.Clipboard : Icon.ArrowRight}
          onAction={submitOrCopy}
          shortcut={replaceByDefault ? { modifiers: ["cmd"], key: "return" } : undefined}
        />
      )}
      {locked && source && <Action.CopyToClipboard title="Copy Original" content={source} />}
      {running && (
        <Action
          title="Cancel Generation"
          shortcut={{ modifiers: ["ctrl"], key: "x" }}
          icon={Icon.Stop}
          onAction={session.cancel}
        />
      )}
      {status === "complete" && !locked && (
        <Action
          title="Regenerate"
          shortcut={Keyboard.Shortcut.Common.Refresh}
          icon={Icon.ArrowClockwise}
          onAction={session.submit}
        />
      )}
      {languageAction("target")}
      {languageAction("source")}
      {!locked && (
        <ActionPanel.Submenu title="Change Preset" icon={Icon.Wand}>
          {library.items.map((item) => (
            <Action
              key={item.id}
              title={item.name}
              icon={item.id === preset.id ? Icon.CheckCircle : Icon.Circle}
              onAction={() => selectPreset(item.id)}
            />
          ))}
        </ActionPanel.Submenu>
      )}
      {!locked && (
        <Action
          title="Manage Presets"
          icon={Icon.PencilSquare}
          shortcut={{ modifiers: ["cmd", "shift"], key: "p" }}
          onAction={() => push(<PresetManager session={session} select={selectPreset} />)}
        />
      )}
      <Action
        title="History"
        icon={Icon.List}
        shortcut={{ modifiers: ["cmd", "shift"], key: "h" }}
        onAction={() =>
          push(<HistoryView session={session} locked={locked} isBusy={() => outputBusy.current} />)
        }
      />
      {!locked && (
        <Action
          title="TextShift Settings"
          icon={Icon.Gear}
          shortcut={{ modifiers: ["cmd", "shift"], key: "," }}
          onAction={configure}
        />
      )}
    </ActionPanel>
  );

  const heading = polishing ? "Polished Text" : "Translation";
  const body =
    locked && !result
      ? `Settings saved. Reopen ${title} to continue.`
      : error
        ? "### Request failed\n\n" + plain(error)
        : result
          ? plain(result)
          : running
            ? "Waiting for the model…"
            : status === "cancelled"
              ? "Generation cancelled. Press Enter to try again."
              : source.trim()
                ? `Press **Enter** to ${title.toLowerCase()} your text.`
                : "Type or paste text above, then press **Enter**.";
  const detail = polishing ? body : body + "\n\n---\n\n" + plain(directionLabel(settings, view.languages));
  const model = `${settings.provider.kind} · ${settings.provider.model}`;
  return (
    <List
      navigationTitle={`TextShift · ${title}`}
      isLoading={running}
      filtering={false}
      throttle={false}
      searchText={source}
      onSearchTextChange={session.edit}
      searchBarPlaceholder={`Enter text to ${title.toLowerCase()}…`}
      searchBarAccessory={
        !locked ? (
          <List.Dropdown tooltip="Prompt Preset" value={preset.id} onChange={selectPreset}>
            {library.items.map((item) => (
              <List.Dropdown.Item key={item.id} value={item.id} title={item.name} />
            ))}
          </List.Dropdown>
        ) : null
      }
      isShowingDetail
    >
      <List.Section title={model}>
        <List.Item
          id="result"
          title={heading}
          icon={{ source: polishing ? Icon.Wand : Icon.Globe, tintColor: Color.Green }}
          actions={actions}
          detail={<List.Item.Detail markdown={detail} />}
        />
        <List.Item
          id="source"
          title="Original"
          icon={Icon.Text}
          actions={actions}
          detail={<List.Item.Detail markdown={plain(source) || "No text selected."} />}
        />
      </List.Section>
    </List>
  );
}
