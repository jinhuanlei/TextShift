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

Test changes to selection, automatic generation, or replacement directly in T3 Code and Raycast. Use Codex Computer Use or Claude Code’s built-in `computer-use` MCP server. If blocked, report what remains unverified.
