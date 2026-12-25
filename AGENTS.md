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

Run an end-to-end test before pushing any UI change, new feature, or change to selection, automatic generation, or replacement. Test in Raycast, and also in T3 Code for selection, automatic generation, and replacement. Simulated hosts and unit tests do not count.

1. If the Codex provider is available, you may delegate the test to a Codex Sol model, which uses Codex Computer Use.
2. Otherwise, use Claude Code’s built-in `computer-use` MCP server if the session has it.
3. If neither works, ask the user whether to use `osascript` or to troubleshoot the blocked tool. Do not use `osascript` without that approval.

Do not push until the test passes. If it cannot run, report what remains unverified and let the user decide.
