import {
  Action,
  ActionPanel,
  Alert,
  confirmAlert,
  Detail,
  Form,
  Icon,
  showInFinder,
  showToast,
  Toast,
} from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { parseBackup, previewBackup } from "./backup";
import { readBackupFile, writeBackupFile } from "./backup-file";
import { ServiceError } from "./service";
import { exportBackup, importBackup } from "./storage";

export type BackupViewProps = {
  mode: "import" | "export";
  // The parent owns navigation: it pops this view in both callbacks.
  onRestored: () => void;
  onCancel: () => void;
};

export function BackupView(props: BackupViewProps) {
  return props.mode === "import" ? <ImportView {...props} /> : <ExportView {...props} />;
}

// Only our own messages are shown. Other errors could quote a path or file content.
async function fail(title: string, error: unknown) {
  await showToast({
    style: Toast.Style.Failure,
    title,
    message: error instanceof ServiceError ? error.message : "Try again.",
  });
}

// One action at a time, so a double submit cannot start a second write.
function useBusy() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  async function run(task: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await task();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { busy, run };
}

// The fence keeps names from the file from rendering as Markdown, including remote images.
function previewMarkdown(text: string) {
  const backup = parseBackup(text);
  let json = JSON.stringify(previewBackup(backup), null, 2);
  // Also mask a key that was pasted into a name, model, or address.
  for (const { apiKey } of backup.services) {
    if (apiKey) json = json.replaceAll(JSON.stringify(apiKey).slice(1, -1), "••••••••");
  }
  return `# Restore Preview\n\nThese settings will replace all current TextShift settings. Local history is kept.\n\n\`\`\`json\n${json}\n\`\`\``;
}

function ImportView({ onRestored, onCancel }: BackupViewProps) {
  const { busy, run } = useBusy();
  const [files, setFiles] = useState<string[]>([]);
  // `text` is exactly what was previewed. The file is not read again on restore.
  const [preview, setPreview] = useState<{ text: string; markdown: string }>();
  const selected = useRef<string | undefined>(undefined);
  const mounted = useRef(true);
  const restored = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function choose(value: string[]) {
    selected.current = value[0];
    setFiles(value);
  }

  const load = () =>
    run(async () => {
      const path = selected.current;
      if (!path) {
        await showToast({ style: Toast.Style.Failure, title: "Choose a backup file" });
        return;
      }
      try {
        const text = await readBackupFile(path);
        // Drop a result for a selection that changed or a view that closed meanwhile.
        if (mounted.current && selected.current === path) {
          setPreview({ text, markdown: previewMarkdown(text) });
        }
      } catch (error) {
        await fail("Could not preview backup", error);
      }
    });

  const restore = (text: string) =>
    run(async () => {
      if (restored.current) return;
      const confirmed = await confirmAlert({
        title: "Replace all settings?",
        message: "Services, API keys, presets, and preferences will be replaced. Local history is kept.",
        primaryAction: { title: "Replace Settings", style: Alert.ActionStyle.Destructive },
      });
      if (!confirmed || !mounted.current) return;
      try {
        await importBackup(text);
      } catch (error) {
        await fail("Could not restore backup", error);
        return;
      }
      restored.current = true;
      await showToast({
        style: Toast.Style.Success,
        title: "Settings restored",
        message: "Reopen the command to use them.",
      });
      onRestored();
    });

  if (preview) {
    return (
      <Detail
        isLoading={busy}
        navigationTitle="Restore Preview"
        markdown={preview.markdown}
        actions={
          <ActionPanel>
            <Action title="Replace Settings" icon={Icon.Download} onAction={() => restore(preview.text)} />
            <Action
              title="Choose Another File"
              icon={Icon.ArrowLeft}
              onAction={() => {
                if (!busy) setPreview(undefined);
              }}
            />
            <Action title="Cancel" icon={Icon.XMarkCircle} onAction={onCancel} />
          </ActionPanel>
        }
      />
    );
  }

  return (
    <Form
      isLoading={busy}
      navigationTitle="Import Configuration"
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Preview Backup" icon={Icon.Eye} onSubmit={load} />
          <Action title="Cancel" icon={Icon.XMarkCircle} onAction={onCancel} />
        </ActionPanel>
      }
    >
      <Form.FilePicker
        id="file"
        title="Backup File"
        allowMultipleSelection={false}
        value={files}
        onChange={choose}
      />
      <Form.Description text="Choose a TextShift JSON backup. Nothing changes until you confirm the preview." />
    </Form>
  );
}

function ExportView({ onCancel }: BackupViewProps) {
  const { busy, run } = useBusy();
  const [folders, setFolders] = useState<string[]>([]);
  const [saved, setSaved] = useState<string>();
  const done = useRef(false);

  async function reveal(path: string) {
    try {
      await showInFinder(path);
    } catch {
      await showToast({ style: Toast.Style.Failure, title: "Could not open Finder" });
    }
  }

  const save = () =>
    run(async () => {
      if (done.current) return;
      const folder = folders[0];
      if (!folder) {
        await showToast({ style: Toast.Style.Failure, title: "Choose a destination folder" });
        return;
      }
      let path: string;
      try {
        path = await writeBackupFile(folder, await exportBackup());
      } catch (error) {
        await fail("Could not export backup", error);
        return;
      }
      done.current = true;
      setSaved(path);
      await showToast({ style: Toast.Style.Success, title: "Backup exported" });
      await reveal(path);
    });

  if (saved) {
    return (
      <Detail
        navigationTitle="Backup Exported"
        markdown={
          "# Backup Exported\n\nThe file contains your API keys in **unencrypted plain text**. Store it securely."
        }
        actions={
          <ActionPanel>
            <Action title="Show in Finder" icon={Icon.Finder} onAction={() => reveal(saved)} />
            <Action title="Done" icon={Icon.Checkmark} onAction={onCancel} />
          </ActionPanel>
        }
      />
    );
  }

  return (
    <Form
      isLoading={busy}
      navigationTitle="Export Configuration"
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Export Unencrypted Backup" icon={Icon.Upload} onSubmit={save} />
          <Action title="Cancel" icon={Icon.XMarkCircle} onAction={onCancel} />
        </ActionPanel>
      }
    >
      <Form.Description
        title="Warning"
        text="The backup contains all API keys in unencrypted plain text. Anyone who can read the file can use them. Avoid shared or synced folders."
      />
      <Form.FilePicker
        id="folder"
        title="Destination Folder"
        allowMultipleSelection={false}
        canChooseDirectories
        canChooseFiles={false}
        value={folders}
        onChange={setFolders}
      />
    </Form>
  );
}
