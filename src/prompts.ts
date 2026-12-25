import type { Command, Settings } from "./config";
import { activePreset, Preset, Variable } from "./presets";

export type Message = { role: "system" | "user"; content: string };
export type Language = { code: string; name: string };
export type Languages = { source: Language; target: Language };
export const auto = { code: "auto", name: "auto" };
export const automatic = { source: auto, target: auto };

const english = new Intl.DisplayNames("en", { type: "language" });
export const languages: Language[] = [
  { code: "zh-Hans", name: "Simplified Chinese" },
  { code: "zh-Hant", name: "Traditional Chinese" },
  ..."en ja ko es fr de it pt pt-BR ru ar nl sv pl hi vi th id tr uk cs da fi el he hu ms no ro sk bg ca et bn fa fil hr lt lv sl sr sw ta te ur yue"
    .split(" ")
    .map((code) => ({ code, name: english.of(code) ?? code })),
];

export function usesLanguage(preset: Preset, side: keyof Languages) {
  return [preset.system, preset.user].some(
    (template) => template.includes(`{{${side}Language}}`) || template.includes(`{{${side}LanguageCode}}`),
  );
}

export function directionLabel(settings: Settings, { source, target }: Languages) {
  const preset = activePreset(settings.presets.translate);
  if (!usesLanguage(preset, "target")) return "Target set by preset";
  const from = usesLanguage(preset, "source") ? source : auto;
  if (from.code === "auto" && target.code === "auto")
    return `Auto · ${settings.primary} ⇄ ${settings.secondary}`;
  return `${from.code === "auto" ? "Auto" : from.name} → ${target.code === "auto" ? "Auto" : target.name}`;
}

export function messages(
  command: Command,
  settings: Pick<Settings, "primary" | "secondary" | "presets">,
  text: string,
  languages: Languages = automatic,
  preset = activePreset(settings.presets[command]),
): [Message, Message] {
  const source = command === "translate" ? languages.source : auto;
  const target = command === "translate" ? languages.target : { name: "same", code: "same" };
  const values: Record<Variable, string> = {
    text,
    sourceLanguage: source.name,
    sourceLanguageCode: source.code,
    targetLanguage: target.name,
    targetLanguageCode: target.code,
    primaryLanguage: settings.primary,
    secondaryLanguage: settings.secondary,
  };
  // One pass, including when input contains template syntax or replacement patterns.
  const render = (template: string) => template.replace(/\{\{(\w+)\}\}/g, (_, key: Variable) => values[key]);
  return [
    { role: "system", content: render(preset.system) },
    { role: "user", content: render(preset.user) },
  ];
}
