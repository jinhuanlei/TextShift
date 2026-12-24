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
import { Command, Settings, styles } from "./config";
import { Session } from "./session";
import { readSelectedText } from "./native-selection";
import { canReplace, captureSelection, replaceSelection, Selection } from "./selection";
import { checkedGeneration, readSettings, sameProvider, updatePreferences } from "./storage";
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
          session: new Session(command, data.settings, selection.text, checkedGeneration),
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
            session: new Session(command, settings, screen.selection.text, checkedGeneration),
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

// Render model output as plain text, including Markdown links and image syntax.
function plain(text: string) {
  return text.replace(/([\\\u0060*_{}[\]()<>#+.!|~&-])/g, "\\$1").replaceAll("\n", "  \n");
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
    if (status === "complete" && lastFailed.current) {
      lastFailed.current = undefined;
      void persist({ failedTest: undefined });
    }
  }, [status]);

  async function persist(changes: Partial<Pick<Settings, "polishStyle" | "failedTest">>) {
    try {
      await updatePreferences(settings.provider, changes);
    } catch {
      await failure("Could not save preferences");
    }
  }

  function changeStyle(value: string) {
    const style = styles.find((s) => s === value);
    if (!style || style === session.snapshot().settings.polishStyle || locked) return;
    session.changeStyle(style);
    void persist({ polishStyle: style });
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
      try {
        await Clipboard.copy(current.result);
        if (session.snapshot() === current) await close();
      } catch {
        await failure(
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
      {polishing && !locked && (
        <ActionPanel.Submenu title="Change Style" icon={Icon.Wand}>
          {styles.map((style) => (
            <Action
              key={style}
              title={style}
              icon={style === settings.polishStyle ? Icon.CheckCircle : Icon.Circle}
              onAction={() => changeStyle(style)}
            />
          ))}
        </ActionPanel.Submenu>
      )}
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
        polishing && !locked ? (
          <List.Dropdown tooltip="Writing Style" value={settings.polishStyle} onChange={changeStyle}>
            {styles.map((style) => (
              <List.Dropdown.Item key={style} value={style} title={style} />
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
          detail={<List.Item.Detail markdown={body} />}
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
