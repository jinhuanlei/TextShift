# TextShift

Translate and polish selected text in Raycast on macOS. This personal M3 build uses one Ollama or keyless Chat Completions endpoint at a time.

## Run locally

Use Node.js 22.22.2 or newer, Raycast, and Apple Command Line Tools or Xcode. The npm development and build scripts compile a small macOS selection reader from `native/read-selection.m`.

```sh
npm ci
npm run dev
```

1. In Raycast, search for **TextShift** and run **Polish** or **Translate**. Both commands open **Add Provider** on first use.
2. Pick **Ollama** and select an installed model. For a keyless compatible endpoint, choose **Custom**, enter its base URL, and pick or enter a model ID. Press **⌘R** to refresh the list.
3. **⌘T** runs **Test Connection** with a short fixed message. This can incur usage. Press **⌘Enter** to save and continue. A failed test pauses automatic generation until you retry.
4. A nonblank selection runs once. TextShift reads the selection through macOS Accessibility without simulating Copy or reading the clipboard. If no selection is available, the app does not expose it, or access is denied, the input stays empty. Type or paste text and press **Enter**. Editing a running request cancels it. Changing a draft never triggers generation.
5. Choose a preset in the top-right dropdown. Each command remembers its own selection. Changing a preset reruns the last submitted text only if you have not edited it.
6. When the result is ready, press **Enter** to replace the selected text in the original app or **⌘Enter** to copy the result. For manual input or edits that differ from the original selection, **Enter** copies the result. Both commands check the app and the selected text again before pasting. Keep the original field selected. Identical text in two fields of the same app cannot be distinguished. If verification fails, press **⌘Enter** to copy instead.

Use **⌘K** for actions, including **TextShift Settings**. Change the endpoint or model in settings and reopen the command. The working view cannot switch providers. Turning off **Auto-load selected text** skips selection reads. Translation defaults to Simplified Chinese and English.

## Presets and languages

Open **⌘K → Manage Presets** (⇧⌘P) in either command. Create a preset or duplicate one to edit its **System Prompt** and **User Prompt** independently. Keep `{{text}}` in the user prompt. In the editor, use ⌘K to append variables or ⇧⌘P to preview both messages with sample text locally. TextShift expands placeholders once and sends the two templates exactly as previewed for the same input and language settings.

- **Polish** includes General, Technical, Casual, Professional, Concise, and Grammar Only.
- **Translate** includes General, Technical, Academic, Literal, Natural, and Dictionary. In Auto mode, text in the primary language translates to the second language. Other languages translate to the primary language. Use **Translate From** (⇧⌘T) or **Translate To** (⌘T) to override the direction for this window. Search by language name or code and choose Auto to clear an override.
- **Variables** include `{{text}}`, `{{sourceLanguage}}`, `{{targetLanguage}}`, `{{sourceLanguageCode}}`, `{{targetLanguageCode}}`, `{{primaryLanguage}}`, and `{{secondaryLanguage}}`. A translation preset without a target name or code variable controls its own target.
- **General** can be edited and reset. Deleting the active preset returns that command to General and keeps the input ready for Enter without sending it.

M1 settings are upgraded in memory on load and saved in the new format on the next settings write. Your provider, model, language pair, selection preference, and last Polish style carry over. Updates preserve saved templates. To adopt a newer built-in prompt, open **Manage Presets**, select it, and choose **⌘K → Reset Preset**. Duplicate it first if you want to keep edits.

## Copying and history

**TextShift Settings** holds three options: automatic copy (on by default), save history (on by default), and the history limit (100 by default).

- **Automatic copy** writes the result to the clipboard once, only after the latest request finishes successfully. Drafts, cancelled, failed, interrupted, and superseded requests are never copied. It never pastes into another app.
- **Copy failures**, automatic or manual, keep the result on screen. Choose **Retry Copy** in the error message, or use **Copy Result**. Neither one generates again.
- **History** saves the original text, result, command, preset, service, model, languages, and time, locally, under the same success rule as automatic copy. Turning it off stops new entries and keeps existing ones until you delete them.

Open **⌘K → History** (⇧⌘H) to search saved entries, copy a result or the original, delete one entry, or clear everything after a confirmation. **Rerun with Translate** or **Rerun with Polish** sends the saved original from the current window, using its current preset, languages, service, and model, even if another command created the entry. TextShift asks before it replaces different text in the window. If the rerun text differs from your original selection, **Enter** copies the result instead of replacing it.

## Verification

- `npm run check` runs TypeScript, ESLint, local tests and a distribution build.
- `npm run test:ollama -- qwen3.5:9b` runs a live smoke test against an installed model. Substitute a different local model ID if needed. The test uses fixed sample text.
- `npm run bundle` builds a local installation archive.

Multiple saved services, cloud credentials, non-streaming mode, and backups are planned for later milestones. See [the development plan](DEV_PLAN.md) for acceptance status.
