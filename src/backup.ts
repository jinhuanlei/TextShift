// Plaintext configuration backup. Pure: it never touches storage or the network.
// JSON and schema errors can quote the file, including keys, so only field paths leave this module.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CommandRef,
  commandRefSchema,
  commands,
  hasRequiredKey,
  listServices,
  preferencesSchema,
  presetsSchema,
  serviceFields,
  State,
} from "./accounts";
import { ServiceError } from "./service";

const format = "textshift-backup";
const version = 1;
const id = z.string().trim().min(1);

const backupSchema = z
  .object({
    format: z.literal(format),
    version: z.literal(version),
    services: z.array(
      serviceFields
        .extend({ id, auth: z.enum(["none", "apiKey"]) })
        .refine((s) => (s.auth === "apiKey") === !!s.apiKey && hasRequiredKey(s), { path: ["apiKey"] }),
    ),
    defaults: z.object({ global: id.nullable(), translate: commandRefSchema, polish: commandRefSchema }),
    presets: presetsSchema,
    preferences: preferencesSchema,
  })
  .superRefine(({ services, defaults }, ctx) => {
    const ids = new Set(services.map((s) => s.id));
    const fail = (...path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", path, message: "Invalid." });
    if (ids.size !== services.length) fail("services", "id");
    if (new Set(services.map((s) => s.name.toLowerCase())).size !== services.length) fail("services", "name");
    if (defaults.global !== null && !ids.has(defaults.global)) fail("defaults", "global");
    for (const command of commands) {
      const ref = defaults[command];
      if (ref.mode === "service" && !ids.has(ref.serviceId)) fail("defaults", command);
    }
  });
export type Backup = z.infer<typeof backupSchema>;

export function serializeBackup(state: State) {
  const { services, damaged } = listServices(state);
  if (damaged.length) throw new ServiceError("Repair or delete damaged services before exporting.");
  const backup = {
    format,
    version,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    services: services.map(({ revision: _, ...s }) => ({ ...s, auth: s.apiKey ? "apiKey" : "none" })),
    defaults: { global: state.global, ...state.commands },
    presets: state.presets,
    preferences: state.preferences,
  };
  const checked = backupSchema.safeParse(backup);
  if (!checked.success) {
    throw new ServiceError("Settings have broken references. Repair them before exporting.");
  }
  return JSON.stringify(checked.data, null, 2);
}

export function parseBackup(text: string): Backup {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ServiceError("The file is not valid JSON.");
  }
  if (raw?.format !== format) throw new ServiceError("This is not a TextShift backup.");
  if (raw.version !== version) throw new ServiceError("This backup version is not supported.");
  const parsed = backupSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new ServiceError(`Invalid backup. Check: ${fields.slice(0, 5).join(", ")}.`);
  }
  return parsed.data;
}

// Safe to render: keys are replaced by a constant mask, and references are shown by name.
export function previewBackup({ services, defaults, presets, preferences }: Backup) {
  const name = (serviceId: string) => services.find((s) => s.id === serviceId)!.name;
  const label = (ref: CommandRef) =>
    ref.mode === "service" ? { mode: ref.mode, service: name(ref.serviceId), model: ref.model } : ref;
  const library = ({ selected, items }: Backup["presets"]["polish"]) => ({
    selected: items.find((p) => p.id === selected)!.name,
    presets: items.map((p) => p.name),
  });
  return {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    services: services.map(({ id: _, apiKey, ...s }) => ({
      ...s,
      ...(apiKey ? { apiKey: "••••••••" } : {}),
    })),
    defaults: {
      global: defaults.global === null ? null : name(defaults.global),
      translate: label(defaults.translate),
      polish: label(defaults.polish),
    },
    presets: { translate: library(presets.translate), polish: library(presets.polish) },
    preferences,
  };
}

// Every service gets a new identity, so windows bound before the import stop sending.
export function restoreState(backup: Backup): State {
  const ids = new Map(backup.services.map((s) => [s.id, randomUUID()]));
  const remap = (ref: CommandRef): CommandRef =>
    ref.mode === "service" ? { ...ref, serviceId: ids.get(ref.serviceId)! } : ref;
  return {
    version: 3,
    preferences: backup.preferences,
    presets: backup.presets,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    services: backup.services.map(({ auth: _, ...s }) => ({
      ...s,
      id: ids.get(s.id)!,
      revision: randomUUID(),
    })),
    global: backup.defaults.global === null ? null : ids.get(backup.defaults.global)!,
    commands: { translate: remap(backup.defaults.translate), polish: remap(backup.defaults.polish) },
    tests: {},
  };
}
