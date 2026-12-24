import { z } from "zod";
import { defaultLibrary, librarySchema } from "./presets";

export const ollamaURL = "http://localhost:11434/v1";
export type Command = "translate" | "polish";
export function normalizeURL(value: string) {
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP(S) base URL without credentials, query parameters, or fragments.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|models)$/, "");
  return url.href.replace(/\/+$/, "");
}

const text = z.string().trim().min(1);
export const providerSchema = z.object({
  kind: z.enum(["Ollama", "Custom"]),
  base: text.transform((value, ctx) => {
    try {
      return normalizeURL(value);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "Enter a valid HTTP(S) base URL without credentials or query parameters.",
      });
      return z.NEVER;
    }
  }),
  model: text,
});
export type Provider = z.infer<typeof providerSchema>;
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
