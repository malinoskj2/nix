# Dev bin

- After building a CLI tool meant for regular use, run `dev-bin install <built-binary>`. It copies the binary into `$DEV_BIN` (on `PATH`) as `dev-<name>`, so `target/release/goose-grep` becomes `dev-goose-grep`; call it by that name. Reinstall after each rebuild: it replaces the old copy and records where the new one came from.
- Never copy, link or delete files in `$DEV_BIN` by hand. `dev-bin list` shows what is installed. In a sandbox, `$DEV_BIN` is read-only and `dev-bin install` asks the host to copy from your worktree.
