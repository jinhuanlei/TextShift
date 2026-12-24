import { z } from "zod";
import { defaultLibrary, librarySchema } from "./presets";
import { normalizeURL, ollamaURL, Provider, providerSchema } from "./provider";

export { normalizeURL, ollamaURL, providerSchema };
export type { Provider };
export type Command = "translate" | "polish";

const text = z.string().trim().min(1);
const shared = z.object({
  provider: providerSchema,
  failedTest: text.optional(),
  autoLoad: z.boolean(),
  primary: text,
  secondary: text,
  autoCopy: z.boolean().default(true),
  saveHistory: z.boolean().default(true),
  historyLimit: z.number().int().positive().default(100),
});
const legacy = shared.extend({
  version: z.literal(1),
  polishStyle: z.enum(["General", "Technical", "Casual"]),
});
export const settingsSchema = shared.extend({
  version: z.literal(2),
  presets: z.object({ translate: librarySchema, polish: librarySchema }),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaults = {
  version: 2,
  autoLoad: true,
  primary: "Simplified Chinese",
  secondary: "English",
  autoCopy: true,
  saveHistory: true,
  historyLimit: 100,
  presets: { translate: defaultLibrary("translate"), polish: defaultLibrary("polish") },
} as const;

export type LoadResult =
  { status: "new" } | { status: "ready"; settings: Settings } | { status: "invalid" | "unavailable" };

export async function loadSettings(read: () => Promise<unknown>): Promise<LoadResult> {
  let raw;
  try {
    raw = await read();
  } catch {
    return { status: "unavailable" };
  }
  if (raw === undefined) return { status: "new" };
  try {
    if (typeof raw !== "string") return { status: "invalid" };
    const parsed = JSON.parse(raw);
    // Upgrade in memory. Only an explicit settings write replaces the original data.
    if (parsed?.version === 1) {
      const { polishStyle, ...old } = legacy.parse(parsed);
      return {
        status: "ready",
        settings: {
          ...old,
          version: 2,
          presets: {
            translate: defaultLibrary("translate"),
            polish: defaultLibrary("polish", polishStyle.toLowerCase()),
          },
        },
      };
    }
    return { status: "ready", settings: settingsSchema.parse(parsed) };
  } catch {
    /* Keep the original value available for recovery. */
  }
  return { status: "invalid" };
}
