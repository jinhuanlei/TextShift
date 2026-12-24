import { z } from "zod";

export const ollamaURL = "http://localhost:11434/v1";
export type Command = "translate" | "polish";
export const styles = ["General", "Technical", "Casual"] as const;
export type Style = (typeof styles)[number];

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
export const settingsSchema = z.object({
  version: z.literal(1),
  provider: providerSchema,
  failedTest: text.optional(),
  autoLoad: z.boolean(),
  primary: text,
  secondary: text,
  polishStyle: z.enum(styles),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaults = {
  version: 1,
  autoLoad: true,
  primary: "Simplified Chinese",
  secondary: "English",
  polishStyle: "General",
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
    if (typeof raw === "string") return { status: "ready", settings: settingsSchema.parse(JSON.parse(raw)) };
  } catch {
    /* Keep the original value available for recovery. */
  }
  return { status: "invalid" };
}
