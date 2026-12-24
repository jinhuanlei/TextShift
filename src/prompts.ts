import { Command, Settings, Style } from "./config";

const translation = `Translate the input and return only the translation.
Source: auto. Target: auto.
Infer the main language from the sentence structure and context.
If the source is {{primaryLanguage}}, translate into {{secondaryLanguage}}.
For any other source, translate into {{primaryLanguage}}.
Preserve identifiers, code, URLs, and formatting. Translate ordinary words
naturally even when they are borrowed from another language.`;

const polishing: Record<Style, string> = {
  General:
    "Improve clarity, grammar, and flow in the original language. Preserve meaning, formatting, and identifiers. Return only the revised text.",
  Technical:
    "Improve technical clarity and precision in the original language. Preserve the author's meaning, API names, identifiers, and Markdown. Return only the edited text.",
  Casual:
    "Rewrite in a natural conversational tone in the original language. Keep the meaning and return only the revised text.",
};

export type Message = { role: "system" | "user"; content: string };

export function messages(command: Command, settings: Settings, source: string): Message[] {
  const system =
    command === "polish"
      ? polishing[settings.polishStyle]
      : translation.replace(/{{(primary|secondary)Language}}/g, (_, key) =>
          key === "primary" ? settings.primary : settings.secondary,
        );
  return [
    { role: "system", content: system },
    { role: "user", content: source },
  ];
}
