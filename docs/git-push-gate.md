# Secret scan on push

Every `git push` from the Home Manager hosts (`home`, `mac-vm`) and
from the agent sandbox runs [Betterleaks](https://github.com/betterleaks/betterleaks),
the successor to gitleaks, over the commits being pushed. If it finds a secret,
or can't run, the push is refused.

## How it works

[`users/jesse/git.nix`](../users/jesse/git.nix) registers a config-based hook
(Git 2.54's `hook.<name>.event`) in the global git config:

```ini
[hook "betterleaks-push-gate"]
  event = pre-push
  command = /nix/store/…-betterleaks-pre-push/bin/betterleaks-pre-push
```

Config hooks run before the repository's own hook, and a repository's
`.git/hooks/pre-push`, or one under its `core.hooksPath` (Husky, pre-commit),
still runs afterwards, even when the scan refused, and gets the same refs on
stdin. `core.hooksPath` doesn't turn the scan off. The agent sandbox mounts `~/.config/git` read-only and shares
`/nix/store`, so the same hook applies there.

For each ref the push updates, the hook
([`pkgs/cli/betterleaks-push-gate/src`](../pkgs/cli/betterleaks-push-gate/src))
scans:

- an update: the commits between the remote's old commit and the new one;
- a new branch or tag, or a force push over a commit you don't have: the new
  commit's history, minus what the remote's tracking branches already contain.
  A first push to an empty remote, or a push to a bare URL, scans the whole
  history;
- a deletion: nothing.

A finding prints the rule, file and commit with the secret redacted. Remove
the secret from those commits (amend or rebase, and rotate it if it was real),
then push again. A false positive can go in a `.betterleaksignore` (or
`.gitleaksignore`) fingerprint list at the repository root. Repository
`.betterleaks.toml` configs aren't loaded.

The scan uses the package's own
[`betterleaks.toml`](../pkgs/cli/betterleaks-push-gate/betterleaks.toml) (store path,
not `--unsafe-auto-load-config`): the default rules plus one allowlist for
`generic-password` matches that are a `Buffer` type annotation on a `password`
parameter or a `password` assigned from the `#newPassword` method call, in
`pkgs/cli/secret/secret-unlock*.mts` (`pkgs/secret/` in older commits). Any other match, in those files or elsewhere,
still fails. The GitHub broker's scan uses the same file;
`betterleaks-allowlist` checks the cases.

The hook runs Betterleaks by its store path. If that path is missing, git can't
start the hook and refuses the push.

After a clean scan (or logged bypass), when `git-lfs` is available and the
repository uses Git LFS (`.gitattributes` or `info/attributes` has `filter=lfs`,
local LFS objects exist, or `git lfs ls-files` is non-empty), the hook replays
the original `pre-push` stdin ref list to `git lfs pre-push "$@"`. When invoked
through `orca-host-git` on the host against a sandbox-writable repository, the
hook refuses LFS pushes rather than running `git-lfs` against untrusted
repository config.

Git runs the repository's own `pre-push` hook even after the config hook
refuses, and git-lfs writes its `git lfs pre-push "$@"` hook there whenever
its filter or `git lfs install`, `track` or `migrate` runs; git-lfs has no
setting that stops it. Left alone, that hook would upload a refused push's LFS
objects, and upload a clean push's twice. So before scanning, the gate replaces
a `pre-push` hook (in `.git/hooks` or under `core.hooksPath`) that does nothing
but run git-lfs with its own. That hook exits at once while
`hook.betterleaks-push-gate` is configured for `pre-push` and not disabled, and
otherwise runs `git lfs pre-push` as before. git-lfs never overwrites a hook it
doesn't recognise, so it stays; `git lfs install` and `git lfs update` report
"Hook already exists: pre-push" in such a repository, which is expected. A
hook that does anything else, such as Husky's, is left alone, and one that also
runs `git lfs pre-push` still uploads even when the scan refuses. Its
`post-checkout`, `post-commit` and `post-merge` hooks, which keep lockable files
read-only, are untouched. Under `orca-host-git` the gate leaves the
repository's hooks alone, since that wrapper never runs them.

## `--no-verify`

`git push --no-verify` skips every pre-push hook. The `git` on `PATH` is a thin
wrapper ([`git.sh`](../pkgs/cli/betterleaks-push-gate/git.sh)) that refuses
`push --no-verify`, and its abbreviations, before git runs. `git commit
--no-verify` and every other command pass straight through.

## Emergency bypass

```sh
BETTERLEAKS_PUSH_BYPASS="<reason>" git push
```

The scan is skipped, the repository's own pre-push hook still runs, and a line
with the time, user, host, remote, refs and reason is appended to
`.git/betterleaks-push-bypass.log` in that repository (the common git
directory, for a worktree). If that log can't be written, the push is
refused. Agents are told never to use it.

## GitHub CLI

`gh` pushes commits by running `git push` from `PATH`, so `gh pr create --push`,
`gh repo create --push` and `gh skills publish` go through the hook. Some
commands write to a repository through the API instead, which no local hook
sees. The `gh` on `PATH` is a wrapper that first runs
[`gh-write-check`](../pkgs/cli/gh-write-check), which refuses them:

- `gh repo sync`, whose remote mode moves a fork's branch through the
  merge-upstream and git refs APIs;
- `gh api` writes (any method but `GET` and `HEAD`) to `git/blobs`,
  `git/trees`, `git/commits`, `git/tags`, `git/refs`, `contents/` and
  `merge-upstream`;
- `gh api graphql` with a `createCommitOnBranch` mutation, or with a query on
  stdin or in a pipe, which can't be read without taking it from `gh`.

Push with git and use `gh` for the pull request. The wrapper doesn't cover
gists, release assets, `gh codespace cp`, extensions or `gh` aliases that
expand to the refused commands.

## Limits

This is a guardrail against accidents, not a security boundary. Calling git or
`gh` by store path, a git older than 2.54, `-c hook.betterleaks-push-gate.command=…`
or a git alias for `push --no-verify` all get around it. Betterleaks reads
commit diffs, so a secret that only appears in a merge commit's conflict
resolution isn't seen.

For public repositories, also turn on GitHub's secret scanning push protection
(Settings → Advanced Security → Secret Protection and Push protection), which
GitHub checks server-side on every push, including API writes.
