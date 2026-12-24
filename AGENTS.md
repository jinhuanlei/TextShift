# TextShift

## Language

- Write all code in English, including identifiers, comments, documentation strings, test descriptions, and diagnostic messages.
- Write every project prompt in English, including system and user templates, built-in presets, examples, test prompts, and connection checks.
- Use English language names in prompt variables, such as `Simplified Chinese`. Preserve language codes, model IDs, and the original input in `{{text}}`. Follow the requested output language.
- Keep the entire contents of `AGENTS.md` and `CLAUDE.md` in English.

## Version Control

- Create a local Git commit for each completed change. Verify the staged diff before committing and check the working tree afterward.
- Describe only the change in the commit message. Do not include attribution trailers.

## Desktop end-to-end testing

For changes to selection capture, automatic generation, or replacement, run the following test in the real T3 Code and Raycast apps on the same macOS desktop. Use Codex Computer Use in Codex and the built-in [`computer-use` MCP server](https://code.claude.com/docs/en/computer-use) in Claude Code. Run the test yourself. If desktop access is unavailable, report the blocker and mark the affected steps unverified. Mock tests alone do not establish a desktop pass.

1. Verify Raycast is running the current TextShift development build with auto-load enabled. Use an empty T3 Code composer. Preserve existing drafts and never send a test message.
2. Type `Keep this. how is you` and select only `how is you`. Launch TextShift Polish in Raycast. Verify that only the selected phrase appears and polishing starts automatically.
3. Confirm that Raycast shows the completed result and **Replace Selected Text** as the default action. Press Enter in Raycast. Verify that the T3 Code draft contains `Keep this. ` followed by the displayed result, with the prefix unchanged.
4. Leave the draft populated but collapse the selection. Reopen Polish. Verify that the input stays blank and generation stays idle. Do not simulate Copy or read clipboard contents to obtain the selection. Check for an alert sound if system audio is available. Never change system volume or mute settings.
5. Type a short sample in Raycast and pause. Verify that manual edits stay idle until you press Enter in Raycast.
6. If the focus fallback changed, also exercise the missing-focus path. Distinguish forced conditions from naturally observed behavior and restore the normal build after testing.
7. Remove only your test text, restore any settings you changed, and report what you observed. Repeat the relevant steps for Translate when shared behavior changes.
