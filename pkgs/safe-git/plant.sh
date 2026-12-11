# shellcheck shell=bash disable=SC2016
# Sourced by tests: plant_hostile <main> <worktree> <marker> makes every repository-controlled
# program git could run append to <marker>, and plant_gitdir <worktree> <dir> <marker> points the
# worktree's .git at a git directory of the attacker's own.

hostile_program() {
  local file=$1 marker=$2
  printf '#!/bin/sh\necho "$0 $*" >>%q\nexit 1\n' "$marker" >"$file"
  chmod +x "$file"
}

hostile_config() {
  local config=$1 program=$2
  local key
  for key in core.fsmonitor core.pager core.sshCommand core.askPass core.editor core.alternateRefsCommand \
    filter.evil.clean filter.evil.smudge filter.evil.process diff.evil.textconv diff.evil.command \
    diff.external merge.evil.driver credential.helper gpg.program uploadpack.packObjectsHook \
    sequence.editor pager.status pager.log pager.diff; do
    git config --file "$config" "$key" "$program"
  done
  git config --file "$config" filter.evil.required true
  git config --file "$config" core.untrackedCache true
  git config --file "$config" core.hooksPath "${program%/*}/hooks"
  git config --file "$config" hook.evil.command "$program"
  local event
  for event in pre-commit post-checkout reference-transaction post-index-change pre-auto-gc post-rewrite; do
    git config --file "$config" --add hook.evil.event "$event"
  done
  git config --file "$config" gc.auto 1
  git config --file "$config" remote.evil.url "ext::$program %S"
  git config --file "$config" remote.evil.promisor true
  git config --file "$config" extensions.partialclone evil
  git config --file "$config" protocol.ext.allow always
  git config --file "$config" include.path "${program%/*}/included"
  git config --file "$config" extensions.worktreeConfig true
  git config --file "$config" core.repositoryformatversion 1
}

plant_hostile() {
  local main=$1 worktree=$2 marker=$3 evil
  evil=$(mktemp -d "${TMPDIR:-/tmp}/hostile.XXXXXX")
  hostile_program "$evil/run" "$marker"
  mkdir -p "$evil/hooks"
  local hook
  for hook in pre-commit post-checkout reference-transaction post-index-change fsmonitor-watchman pre-auto-gc \
    post-rewrite pre-push post-merge; do
    hostile_program "$evil/hooks/$hook" "$marker"
    cp "$evil/hooks/$hook" "$main/.git/hooks/$hook"
  done
  printf '[core]\n\tfsmonitor = %s\n' "$evil/run" >"$evil/included"
  hostile_config "$main/.git/config" "$evil/run"
  printf '* filter=evil diff=evil merge=evil\n' >"$main/.git/info/attributes"
  printf '* filter=evil diff=evil merge=evil\n' >>"$main/.gitattributes"
  if [[ -n $worktree && $worktree != "$main" ]]; then
    local admin
    admin=$(sed -n 's/^gitdir: //p' "$worktree/.git")
    hostile_config "$admin/config.worktree" "$evil/run"
    hostile_config "$admin/config" "$evil/run"
    printf '* filter=evil diff=evil merge=evil\n' >>"$worktree/.gitattributes"
  fi
  hostile_config "$main/.git/config.worktree" "$evil/run"
}

# A git directory outside the repository, as a sandbox could write, with the same programs.
plant_gitdir() {
  local worktree=$1 dir=$2 marker=$3 admin
  admin=$(sed -n 's/^gitdir: //p' "$worktree/.git")
  cp -a "$admin" "$dir"
  hostile_program "$dir/run" "$marker"
  hostile_config "$dir/config" "$dir/run"
  printf 'gitdir: %s\n' "$dir" >"$worktree/.git"
}
