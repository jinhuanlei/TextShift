import {
  Action,
  ActionPanel,
  Alert,
  confirmAlert,
  Icon,
  Keyboard,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { copyFailed, effects } from "./effects";
import { clearHistory, deleteHistory, HistoryEntry, listHistory } from "./history";
import { plain } from "./markdown";
import { Session } from "./session";

const names = { translate: "Translate", polish: "Polish" };
const failure = (title: string) => showToast({ style: Toast.Style.Failure, title });

export function HistoryView({
  session,
  locked,
  isBusy,
}: {
  session: Session;
  locked: boolean;
  isBusy: () => boolean;
}) {
  const { pop } = useNavigation();
  const status = useSyncExternalStore(session.subscribe, () => session.snapshot().status);
  const { saveHistory } = session.snapshot().settings;
  const [entries, setEntries] = useState<HistoryEntry[]>();
  const [broken, setBroken] = useState(false);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    try {
      setEntries(await listHistory());
      setBroken(false);
    } catch {
      setEntries([]);
      setBroken(true);
    }
  }, []);
  // A generation may finish while this view is open, so reload after its pending writes.
  useEffect(() => {
    void effects.settled().then(load);
  }, [load, status]);

  async function change(write: () => Promise<void>, title: string) {
    try {
      await write();
    } catch {
      await failure(title);
    }
    await load();
  }

  async function copy(text: string) {
    try {
      await effects.copy(text);
      await showToast({ style: Toast.Style.Success, title: "Copied" });
    } catch {
      await copyFailed(text);
    }
  }

  async function rerun(source: string) {
    if (isBusy()) return;
    const before = session.snapshot();
    if (before.source.trim() && before.source !== source) {
      const confirmed = await confirmAlert({
        title: "Replace the current text?",
        message: "Rerunning this entry discards the text and result in the current window.",
        primaryAction: { title: "Replace and Rerun", style: Alert.ActionStyle.Destructive },
      });
      if (!confirmed || isBusy() || session.snapshot().source !== before.source) return;
    }
    pop();
    session.rerun(source);
  }

  async function clear() {
    const confirmed = await confirmAlert({
      title: "Clear all history?",
      message: "This deletes every saved entry and cannot be undone.",
      primaryAction: { title: "Clear History", style: Alert.ActionStyle.Destructive },
    });
    if (confirmed) await change(clearHistory, "Could not clear history");
  }

  const needle = query.trim().toLowerCase();
  const shown = (entries ?? []).filter((entry) =>
    [entry.source, entry.result, entry.presetName, entry.model, names[entry.command]].some((value) =>
      value.toLowerCase().includes(needle),
    ),
  );

  return (
    <List
      navigationTitle="TextShift · History"
      isLoading={!entries}
      filtering={false}
      onSearchTextChange={setQuery}
      searchBarPlaceholder="Search history…"
      isShowingDetail={shown.length > 0}
    >
      <List.EmptyView
        title={broken ? "Could not read history" : needle ? "No matching entries" : "No history yet"}
        description={
          broken
            ? "Your saved data has not been changed. Retry, or clear history to start again."
            : saveHistory
              ? "Successful results appear here."
              : "Saving history is off in TextShift Settings."
        }
        actions={
          broken ? (
            <ActionPanel>
              <Action title="Retry" icon={Icon.ArrowClockwise} onAction={load} />
              <Action
                title="Clear History"
                icon={Icon.Trash}
                style={Action.Style.Destructive}
                onAction={clear}
              />
            </ActionPanel>
          ) : undefined
        }
      />
      <List.Section title={saveHistory ? "Saved Results" : "Saved Results (saving is off)"}>
        {shown.map((entry) => (
          <List.Item
            key={entry.id}
            id={entry.id}
            title={entry.source.trim().replace(/\s+/g, " ").slice(0, 80)}
            detail={
              <List.Item.Detail
                markdown={`### Result\n\n${plain(entry.result)}\n\n### Original\n\n${plain(entry.source)}`}
                metadata={
                  <List.Item.Detail.Metadata>
                    <List.Item.Detail.Metadata.Label title="Command" text={names[entry.command]} />
                    <List.Item.Detail.Metadata.Label title="Preset" text={entry.presetName} />
                    <List.Item.Detail.Metadata.Label title="Service" text={entry.serviceName} />
                    <List.Item.Detail.Metadata.Label title="Model" text={entry.model} />
                    <List.Item.Detail.Metadata.Label
                      title="Languages"
                      text={`${entry.sourceLanguage} → ${entry.targetLanguage}`}
                    />
                    <List.Item.Detail.Metadata.Label
                      title="Language Pair"
                      text={`${entry.primary} ⇄ ${entry.secondary}`}
                    />
                    <List.Item.Detail.Metadata.Label
                      title="Time"
                      text={new Date(entry.timestamp).toLocaleString("en-US")}
                    />
                  </List.Item.Detail.Metadata>
                }
              />
            }
            actions={
              <ActionPanel>
                <Action title="Copy Result" icon={Icon.Clipboard} onAction={() => copy(entry.result)} />
                <Action title="Copy Original" icon={Icon.Text} onAction={() => copy(entry.source)} />
                {!locked && (
                  <Action
                    title={`Rerun with ${names[session.command]}`}
                    icon={Icon.ArrowClockwise}
                    shortcut={Keyboard.Shortcut.Common.Refresh}
                    onAction={() => rerun(entry.source)}
                  />
                )}
                <Action
                  title="Delete Entry"
                  icon={Icon.Trash}
                  style={Action.Style.Destructive}
                  shortcut={Keyboard.Shortcut.Common.Remove}
                  onAction={() => change(() => deleteHistory(entry.id), "Could not delete the entry")}
                />
                <Action
                  title="Clear History"
                  icon={Icon.Trash}
                  style={Action.Style.Destructive}
                  shortcut={Keyboard.Shortcut.Common.RemoveAll}
                  onAction={clear}
                />
              </ActionPanel>
            }
          />
        ))}
      </List.Section>
    </List>
  );
}
