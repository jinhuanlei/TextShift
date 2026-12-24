import {
  Action,
  ActionPanel,
  Form,
  Icon,
  Keyboard,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { modelStore } from "./model-cache";
import { createModelController, idle } from "./model-discovery";
import {
  Connection,
  discoveryBlock,
  matchesModel,
  ModelChoice,
  modelStatus,
  parseModelID,
  selectableModel,
  statusNote,
  visibleModels,
} from "./model-list";
import type { Provider } from "./provider";

type Options = {
  /** The stored version of this service. Omit while adding a new one. */
  saved?: Connection;
  /** The base URL at which the user last entered or confirmed the key. Set it on every key edit. */
  keyBase?: string;
};

export function useModelDiscovery(draft: Connection, { saved, keyBase }: Options = {}) {
  const [controller] = useState(() => createModelController(modelStore));
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const blocked = discoveryBlock(draft, saved, keyBase);
  const key = blocked ? undefined : modelStore.fingerprint(draft, saved);
  useEffect(() => () => controller.close(), [controller]);
  // The fingerprint covers every input that changes the request.
  useEffect(() => void controller.open(blocked ? undefined : draft, saved), [controller, key]);
  // Hide the previous connection's list in the same render, before the effect runs.
  const view = state.key === key ? state : { ...idle, loading: !blocked };
  return { ...view, blocked, refresh: () => void controller.refresh() };
}

export type ModelDiscovery = ReturnType<typeof useModelDiscovery>;

function discoveryMessage({ blocked, error, models, fetchedAt }: ModelDiscovery) {
  if (blocked) return blocked;
  if (error)
    return fetchedAt
      ? `${error} Showing the list from ${new Date(fetchedAt).toLocaleString()}.`
      : `${error} Retry or enter a model ID.`;
  if (models && !models.length) return "No models found. Enter a model ID or refresh.";
  return undefined;
}

const label = ({ id, name }: ModelChoice) => (name && name !== id ? `${name} · ${id}` : id);

const manual = "manual";
const none = "none";

type FieldsProps = {
  discovery: ModelDiscovery;
  value: string;
  onChange: (model: string) => void;
  defaultModel?: string;
};

/** Model dropdown with manual entry. It never selects a model by itself. */
export function ModelFormFields({ discovery, value, onChange, defaultModel }: FieldsProps) {
  const [typing, setTyping] = useState(false);
  const { models, recent, loading } = discovery;
  const choices = visibleModels(models, { selected: typing ? undefined : value, defaultModel, recent });
  const selected = typing ? manual : value ? "id:" + value : none;
  const note = value ? statusNote[modelStatus(value, models)] : undefined;
  const message = discoveryMessage(discovery);
  return (
    <>
      <Form.Dropdown
        id="model"
        title="Model"
        isLoading={loading}
        value={selected}
        onChange={(next) => {
          if (next === selected) return;
          setTyping(next === manual);
          onChange(next.startsWith("id:") ? next.slice(3) : "");
        }}
      >
        <Form.Dropdown.Item value={none} title="Select a Model" />
        {choices.map((choice) => (
          <Form.Dropdown.Item
            key={choice.id}
            value={"id:" + choice.id}
            title={label(choice)}
            keywords={[choice.id, ...(choice.name ? [choice.name] : [])]}
          />
        ))}
        <Form.Dropdown.Item value={manual} title="Enter Model ID…" icon={Icon.Pencil} />
      </Form.Dropdown>
      {typing && (
        <Form.TextField
          id="customModel"
          title="Model ID"
          placeholder="team/model:latest"
          value={value}
          onChange={(next) => onChange(next.trim())}
        />
      )}
      {note && <Form.Description text={note} />}
      {message && <Form.Description title="Models" text={message} />}
    </>
  );
}

type Save = (model: string) => void | Promise<void>;

type PickerProps = {
  /** The service bound to this window. It cannot be changed here. */
  provider: Provider;
  current: string;
  defaultModel?: string;
  onUseTemporarily: Save;
  /** Pass only while the global default still points at this service and connection. */
  onSaveGlobal?: Save;
  /** Pass only while the command still points at this service and connection. */
  onSaveCommand?: Save;
};

export function ModelPicker(props: PickerProps) {
  const { provider, current, defaultModel = provider.model } = props;
  const discovery = useModelDiscovery(provider, { saved: provider });
  const [query, setQuery] = useState("");
  const { pop } = useNavigation();
  const busy = useRef(false);
  const { models, recent } = discovery;
  const choices = visibleModels(models, { selected: current, defaultModel, recent }).filter((choice) =>
    matchesModel(choice, query),
  );
  const typed = parseModelID(query);
  const custom = typed && !choices.some((choice) => choice.id === typed) ? typed : undefined;
  const customStatus = custom ? modelStatus(custom, models) : "listed";
  const message = discoveryMessage(discovery);

  async function choose(save: Save, model: string) {
    if (busy.current) return;
    busy.current = true;
    try {
      await save(model);
      pop();
    } catch {
      await showToast({ style: Toast.Style.Failure, title: "Could not change the model. Try again." });
    } finally {
      busy.current = false;
    }
  }

  const refresh = (
    <Action
      title="Refresh Models"
      icon={Icon.ArrowClockwise}
      shortcut={Keyboard.Shortcut.Common.Refresh}
      onAction={discovery.refresh}
    />
  );

  function actions(model: string) {
    const { onUseTemporarily, onSaveGlobal, onSaveCommand } = props;
    return (
      <ActionPanel>
        {selectableModel(model, models) && (
          <>
            <Action
              title="Use in This Window"
              icon={Icon.Check}
              onAction={() => choose(onUseTemporarily, model)}
            />
            {onSaveCommand && (
              <Action
                title="Save for This Command"
                icon={Icon.Pin}
                onAction={() => choose(onSaveCommand, model)}
              />
            )}
            {onSaveGlobal && (
              <Action
                title="Save as Global Default"
                icon={Icon.Globe}
                onAction={() => choose(onSaveGlobal, model)}
              />
            )}
          </>
        )}
        {refresh}
      </ActionPanel>
    );
  }

  return (
    <List
      navigationTitle={`Model · ${provider.name ?? provider.kind}`}
      searchBarPlaceholder="Search by name or ID, or enter a model ID"
      filtering={false}
      onSearchTextChange={setQuery}
      isLoading={discovery.loading}
      actions={<ActionPanel>{refresh}</ActionPanel>}
    >
      <List.Section title={provider.name ?? provider.kind} subtitle={message}>
        {choices.map((choice) => (
          <List.Item
            key={choice.id}
            id={"model:" + choice.id}
            title={choice.name ?? choice.id}
            subtitle={
              [choice.name && choice.id, !selectableModel(choice.id, models) && statusNote[choice.status]]
                .filter(Boolean)
                .join(" · ") || undefined
            }
            icon={choice.id === current ? Icon.Check : Icon.Circle}
            accessories={[
              ...(choice.id === defaultModel ? [{ tag: "Default" }] : []),
              ...(choice.status === "listed"
                ? []
                : [{ tag: choice.status, tooltip: statusNote[choice.status] }]),
            ]}
            actions={actions(choice.id)}
          />
        ))}
      </List.Section>
      {/* Last, so that Enter on a search picks a match before the literal query. */}
      {custom && (
        <List.Item
          id="custom"
          icon={Icon.Pencil}
          title={selectableModel(custom, models) ? `Use Model ID "${custom}"` : `Model ID "${custom}"`}
          subtitle={
            customStatus === "listed" || customStatus === "unverified" ? undefined : statusNote[customStatus]
          }
          actions={actions(custom)}
        />
      )}
      <List.EmptyView
        title={message ?? "No matching models"}
        description="Type a full model ID to use it."
        actions={<ActionPanel>{refresh}</ActionPanel>}
      />
    </List>
  );
}
