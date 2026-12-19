# Global instructions

## Environment
- OS: NixOS with flakes
- Shell: zsh
- Nix config: `/home/jesse/nix/`

## Preferences
- Terse responses, no unnecessary explanation
- No trailing summaries after completing a task
- Prefer editing existing files over creating new ones
- Avoid long-running benchmarks unless Jesse explicitly requests them or the task is specifically about performance.
- Avoid routine full test suites expected to take 5 minutes or more, including at handoff. Targeted tests are welcome at agent discretion; the 5-minute threshold applies only to full test suites. Still run benchmarks or full suites when Jesse explicitly requests them, and preserve mandatory automated landing checks.
- No comments unless the why is non-obvious. Never write:
  - file headers or summaries describing what a file/module is
  - section labels or comments restating what the next line does
  - cross-reference pointers ("see docs/…", "see foo.nix")
  - comments explaining a change, task or history
