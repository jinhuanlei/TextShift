# TextShift

## Language

- Write all code in English, including identifiers, comments, documentation strings, test descriptions, and diagnostic messages.
- Write every project prompt in English, including system and user templates, built-in presets, examples, test prompts, and connection checks.
- Use English language names in prompt variables, such as `Simplified Chinese`. Preserve language codes, model IDs, and the original input in `{{text}}`. Follow the requested output language.
- Keep the entire contents of `AGENTS.md` and `CLAUDE.md` in English.

## Version Control

- Create a local Git commit for each completed change. Verify the staged diff before committing and check the working tree afterward.
- Describe only the change in the commit message. Do not include attribution trailers.

## Git workflow

This is a solo project. Do not open pull requests or push feature branches.

- Local branches and worktrees are allowed and encouraged, especially for parallel tasks. Small changes may be committed directly to `main`.
- Ship only when the user asks. In the main checkout, on `main`: `git pull --ff-only`, `git merge --squash <branch>`, run the project's checks, commit, `git push`.
- After the push succeeds, remove the worktree and delete the branch with `git branch -D <branch>` (`-d` refuses squash-merged branches). Check first that the branch has no commits or uncommitted files that were left out.

## Desktop end-to-end testing

Run an end-to-end test before pushing any UI change, new feature, or change to selection, automatic generation, or replacement. Test in Raycast, and also in T3 Code for selection, automatic generation, and replacement. Simulated hosts and unit tests do not count.

1. Use `osascript` for any test that depends on the global shortcut. It sends system-wide keys, so Raycast receives them. No approval is needed, but tell the user to stay off the keyboard and mouse first.
2. Before every keystroke, check that the expected window is in front. Select only test text, never send a message in another app, and restore the clipboard afterwards.
3. Use Computer Use (Codex Sol or Claude Code’s `computer-use` MCP server) only to check how the interface looks. In testing, shortcut keys sent by Codex Computer Use did not open TextShift.
4. If `osascript` is blocked, ask the user whether to troubleshoot it.

Do not push until the test passes. If it cannot run, report what remains unverified and let the user decide.
