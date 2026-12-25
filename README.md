# TextShift

Translate and polish selected text in Raycast on macOS. This personal build supports several saved services: OpenAI, Google Gemini, Anthropic Claude, Ollama, and custom endpoints. Version 1 translation is tuned and checked for English and Simplified Chinese only.

## Run locally

Use Node.js 22.22.2 or newer, Raycast, and Apple Command Line Tools or Xcode. The npm development and build scripts compile a small macOS selection reader from `native/read-selection.m`.

```sh
npm ci
npm run dev
```

1. In Raycast, search for **TextShift** and run **Polish** or **Translate**. With no saved service, the command opens **Add Service**. You can also choose **Import Configuration** there to restore a backup.
2. Pick a type under **Service**: OpenAI, Google Gemini, Anthropic Claude, Ollama, or Custom. OpenAI, Gemini, and Claude need an **API Key**. Ollama needs no key and lists your installed models. Built-in services prefill the **Base URL** and **Protocol**. For **Custom**, enter the **Base URL** and choose a **Protocol**; if the endpoint is keyless, set **Authentication** to **None**. Then pick a **Model** or choose **Enter Model ID…**. Press **⌘R** to refresh the list.
3. **⌘T** runs **Test Connection**, which generates one short reply and can incur charges. **Streaming Response** is on by default and is saved per service; the test uses the same mode. **Thinking Effort** (not shown for Custom) is saved per service and defaults to **None**, which turns thinking off or as low as the model allows. A model that rejects the level reports an error: choose another level or **Model Default**. Choose **Save Service** (**⌘Enter**) to continue. A failed test pauses automatic generation until you retry.
4. A nonblank selection runs once. TextShift reads the selection through macOS Accessibility. If that returns nothing, an Electron app such as VS Code or Slack, or an app that does not report its focused control, such as Zed, is asked to run its own **Copy** menu item instead. TextShift reads that text and restores your clipboard, but a clipboard history app may record the copied text. If no selection is available, the app does not expose it, or access is denied, the input stays empty. Type or paste text and press **Enter**. Editing a running request cancels it. Changing a draft never triggers generation.
5. Choose a preset in the top-right dropdown. Each command remembers its own selection. Changing a preset reruns the last submitted text only if you have not edited it.
6. When the result is ready, press **Enter** to replace the selected text in the original app or **⌘Enter** to copy the result. For manual input or edits that differ from the original selection, **Enter** copies the result. Both commands check the app and the selected text again before pasting. Keep the original field selected. Identical text in two fields of the same app cannot be distinguished. If verification fails, press **⌘Enter** to copy instead.

Run **TextShift Settings** from Raycast to manage services, defaults, presets, preferences, and backups. **Configured Services** lists what you have set up, where you add, edit, or delete services. A saved service keeps its type: add another service to use a different one. It is also in **⌘K** (⇧⌘,) inside either command, where presets stay under **Manage Presets** (⇧⌘P). Turning off **Auto-load selected text** skips selection reads. Translation defaults to Simplified Chinese and English.

## Install, update, and roll back

- **Install:** `npm ci`, then `npm run dev` once. Raycast adds TextShift as a development extension and keeps it after you stop the command with Control-C.
- **Update:** `git pull`, `npm ci`, `npm run build:selection`, then `npx ray build -e dist`. This replaces the installed build. Saved settings and history stay. Saved presets keep their old text until you choose **Reset Preset**.
- **Back up first** if the settings matter: **Export Configuration** in TextShift Settings.
- **Roll back:** check out the older commit and run the update steps without `git pull`. A build older than commit `a86b720` cannot read newer settings: it shows **Invalid settings** and changes nothing. Removing the extension in Raycast clears its settings and history.

## Services and models

- **Several services:** use **Add Service** in TextShift Settings. Each keeps its own name, key, and model, so two accounts of one provider can coexist. API keys are kept in Raycast's encrypted local storage.
- **Keys and hosts:** if you change the Base URL to another scheme, host, or port while a key is filled in, nothing is sent to it until you tick **Host Changed**. Switching the **Service** type clears the key and model.
- **Defaults:** the first service becomes the **Global Default**. Both commands inherit it unless you assign a service, and optionally a model, under **Translate Service** or **Polish Service**. Changes apply the next time you open a command.
- **Change Model** (⇧⌘M) in a command window lists models of that window's service only. It cannot switch services or accounts. Submitted text runs again; a draft waits for **Enter**. Choose **Use in This Window**, **Save for This Command** (pins this service and model, so the command stops inheriting), or **Save as Global Default** (changes this service's default model). A save option appears only while that default still uses this service.
- **Delete Service:** choose **Clear (needs setup)** or **Replace with** another service, review **Impact**, and confirm. A cleared command stays unassigned until you pick a service for it. An open window on the deleted service keeps its text, stops sending, and never moves to the replacement.

## Backup and restore

In TextShift Settings, open **⌘K → Export Configuration** and choose a destination folder. The backup is **unencrypted plain-text JSON with your full API keys**. Keep it out of shared or synced folders. It holds services, defaults, presets, and preferences, but not history. Files over 5 MB can be neither exported nor imported.

To restore, choose **Import Configuration**, pick the file, **Preview Backup** (keys are masked), then **Replace Settings** and confirm. This replaces all services, keys, presets, and preferences. Local history is kept. Reopen the command afterwards.

## Presets and languages

Open **⌘K → Manage Presets** (⇧⌘P) in either command. Create a preset or duplicate one to edit its **System Prompt** and **User Prompt** independently. Keep `{{text}}` in the user prompt. In the editor, use ⌘K to append variables or ⇧⌘P to preview both messages with sample text locally. TextShift expands placeholders once and sends the two templates exactly as previewed for the same input and language settings.

- **Polish** includes General, Technical, Casual, Professional, Concise, and Grammar Only.
- **Translate** includes General, Technical, Academic, Literal, Natural, and Dictionary. In Auto mode, text in the primary language translates to the second language. Other languages translate to the primary language. Use **Translate From** (⇧⌘T) or **Translate To** (⌘T) to override the direction for this window. Search by language name or code and choose Auto to clear an override.
- **Variables** include `{{text}}`, `{{sourceLanguage}}`, `{{targetLanguage}}`, `{{sourceLanguageCode}}`, `{{targetLanguageCode}}`, `{{primaryLanguage}}`, and `{{secondaryLanguage}}`. A translation preset without a target name or code variable controls its own target.
- **General** can be edited and reset. Deleting the active preset returns that command to General and keeps the input ready for Enter without sending it.

Earlier single-service settings are upgraded in memory on load and saved in the new format on the next settings write. The old provider becomes the first saved service and the Global Default, and both commands inherit it. Your provider, model, language pair, selection preference, and last Polish style carry over. Updates preserve saved templates. To adopt a newer built-in prompt, open **Manage Presets**, select it, and choose **⌘K → Reset Preset**. Duplicate it first if you want to keep edits.

## Copying and history

**Preferences** in TextShift Settings includes automatic copy (on by default), save history (on by default), and the history limit (100 by default).

- **Automatic copy** writes the result to the clipboard once, only after the latest request finishes successfully. Drafts, cancelled, failed, interrupted, and superseded requests are never copied. It never pastes into another app.
- **Copy failures**, automatic or manual, keep the result on screen. Choose **Retry Copy** in the error message, or use **Copy Result**. Neither one generates again.
- **History** saves the original text, result, command, preset, service, model, languages, and time, locally, under the same success rule as automatic copy. Turning it off stops new entries and keeps existing ones until you delete them.

Open **⌘K → History** (⇧⌘H) to search saved entries, copy a result or the original, delete one entry, or clear everything after a confirmation. **Rerun with Translate** or **Rerun with Polish** sends the saved original from the current window, using its current preset, languages, service, and model, even if another command created the entry. TextShift asks before it replaces different text in the window. If the rerun text differs from your original selection, **Enter** copies the result instead of replacing it.

## Verification

- `npm run check` runs TypeScript, ESLint, local tests and a distribution build.
- `npm run test:ollama -- qwen3.5:9b` runs a live smoke test against an installed model. Substitute a different local model ID if needed. The test uses fixed sample text.
- `npm run test:m4` is an opt-in live check against real services. It is not part of `npm run check`, and generation requests can incur charges. Add `-- --list-only` to list models without generating, or `-- --provider openai|gemini|claude|ollama|custom` to check one.
  - It reads `.env.m4.local` in the project root. The file must be Git-ignored, owned by you, and `chmod 600`. The extension and other checks never load it.
  - Fields: `OPENAI_API_KEY`, `OPENAI_MODEL`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `OLLAMA_MODEL`, `CUSTOM_BASE_URL`, `CUSTOM_PROTOCOL` (`responses`, `chat`, `anthropic`, or `gemini`), `CUSTOM_API_KEY`, `CUSTOM_MODEL`.
  - A cloud service without a key, or Custom without a base URL, is skipped. Ollama is always tried on localhost. An empty model field lets the script pick a small one, or skip when it cannot.
- `npm run bundle` builds a local installation archive.

Raycast desktop end-to-end testing is only partly complete.

## Prompt evaluation

A developer tool that runs fixed synthetic cases against local Ollama (or, with `--provider openai|gemini|claude`, a cloud service using the keys in `.env.m4.local`, which may incur charges) with the built-in presets and default language settings. It never reads your settings, clipboard or history, and it is not part of `npm run check` or the extension bundle.

```sh
npm run eval -- --dry-run
npm run eval -- --model qwen3.5:9b
npm run eval -- --model qwen3.5:9b --command polish --preset technical --category question --repeat 3
npm run eval -- --model qwen3.5:9b --out eval-reports/baseline.json
npm run eval -- --model qwen3.5:9b --baseline eval-reports/baseline.json
npm run eval -- --model qwen3.5:9b --holdout
npm run eval -- --provider gemini --model gemini-3.5-flash-lite
```

- A live run needs `--model`. Without it, the command lists installed models and exits. `--help` and `--dry-run` work offline.
- Requests run one at a time. A failed request is recorded and the run continues. The exit code is 0 for a completed run, even with failing trials.
- **Reports** are written only beneath `eval-reports/`, which Git ignores, and are never overwritten. `--compare` is an alias for `--baseline`.
- **Holdout** cases are skipped unless you pass `--holdout`, which runs only them. Do not use their results to tune prompts.

### Manual review

1. Copy a report, for example to `eval-reports/reviewed.json`.
2. In the copy, add a `review` key to the matching entry of `trials`, beside `status`. Do not put it inside `item`, where `review` holds the criteria. `verdict` is `"pass"` or `"fail"`, and the value looks like this:

   ```json
   { "verdict": "fail", "note": "Answers the question instead of editing it." }
   ```

   `reviewQueue` only lists what still needs a verdict, so do not edit it. Any attempt can be failed, including one that passed the automatic checks. A hard failure cannot be passed, and a failed request cannot be reviewed.

3. Rebuild the summary offline. Without `--out`, this writes a new timestamped report.

```sh
npm run eval -- --review eval-reports/reviewed.json --out eval-reports/reviewed-summary.json
```

The new report keeps each `review` next to the unchanged automatic `status`, and the summary combines the two. Add `--baseline PATH` to compare at the same time.
