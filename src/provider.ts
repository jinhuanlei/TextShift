import { z } from "zod";

export const ollamaURL = "http://localhost:11434/v1";

// Known operation paths that users often paste together with the base URL.
const operation = /\/(chat\/completions|responses|messages|models(\/[^/]+:(streamG|g)enerateContent)?)$/;

export function normalizeURL(value: string) {
  const url = new URL(value.trim());
  if (url.search === "?alt=sse" && url.pathname.endsWith(":streamGenerateContent")) url.search = "";
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP(S) base URL without credentials, query parameters, or fragments.");
  }
  let path = url.pathname.replace(/\/+$/, "");
  while (operation.test(path)) path = path.replace(operation, "").replace(/\/+$/, "");
  url.pathname = path;
  return url.href.replace(/\/+$/, "");
}

const text = z.string().trim().min(1);

// Keep this a plain object schema so that callers can omit or extend fields.
export const providerSchema = z.object({
  kind: z.enum(["Ollama", "Custom", "OpenAI", "Gemini", "Claude"]),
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
  protocol: z.enum(["responses", "chat", "anthropic", "gemini"]).optional(),
  // Restricted to header-safe characters, so that fetch never echoes a key in an error.
  apiKey: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]*$/, "The API key contains unsupported characters.")
    .optional(),
  streaming: z.boolean().optional(),
  // Absent means "none". Custom services never send a thinking setting.
  thinking: z.enum(["none", "low", "medium", "high", "default"]).optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  revision: z.string().optional(),
});
export type Provider = z.infer<typeof providerSchema>;
export type Protocol = NonNullable<Provider["protocol"]>;
export type Thinking = NonNullable<Provider["thinking"]>;

const defaultProtocols: Record<Provider["kind"], Protocol> = {
  Ollama: "chat",
  Custom: "chat",
  OpenAI: "responses",
  Gemini: "gemini",
  Claude: "anthropic",
};

export function protocolOf(provider: Pick<Provider, "kind" | "protocol">): Protocol {
  return provider.protocol ?? defaultProtocols[provider.kind];
}

// The exact generation endpoint. Throws when the base URL is invalid.
export function generationURL(provider: Provider): string {
  const base = normalizeURL(provider.base);
  switch (protocolOf(provider)) {
    case "responses":
      return base + "/responses";
    case "chat":
      return base + "/chat/completions";
    case "anthropic":
      return base + "/messages";
    case "gemini": {
      const [, collection = "models", id = ""] =
        /^(?:(models|tunedModels)\/)?(.*)$/s.exec(provider.model.trim()) ?? [];
      const method = provider.streaming === false ? "generateContent" : "streamGenerateContent?alt=sse";
      return `${base}/${collection}/${encodeURIComponent(id).replace(/%3A/g, ":")}:${method}`;
    }
  }
}
