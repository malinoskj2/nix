# shellcheck shell=bash
set -euo pipefail

script=$1

fresh() {
  rm -rf repo
  git init -q -b main repo
  git -C repo remote add origin git@github.com:example/nix.git
  git -C repo config branch.main.remote origin
  git -C repo config branch.main.merge refs/heads/main
  git -C repo config branch.feature/a.b.base refs/heads/main
  git -C repo config push.autoSetupRemote true
}

refuses() {
  local why=$1
  shift
  fresh
  "$@"
  if git-repo-guard repo 2>err; then
    echo "accepted a repository with $why" >&2
    exit 1
  fi
  grep -q git-repo-guard: err
}

fresh
git-repo-guard repo

refuses 'an fsmonitor' git -C repo config core.fsmonitor 'touch pwned'
refuses 'an ssh command' git -C repo config core.sshCommand 'sh -c pwned'
refuses 'a pager' git -C repo config core.pager less
refuses 'an editor' git -C repo config core.editor vi
refuses 'a hooks path' git -C repo config core.hooksPath /tmp
refuses 'a config hook' git -C repo config hook.x.command pwned
refuses 'an include' git -C repo config include.path /tmp/evil
refuses 'a conditional include' git -C repo config includeIf.gitdir:/.path /tmp/evil
refuses 'a filter' git -C repo config filter.x.clean pwned
refuses 'a textconv' git -C repo config diff.x.textconv pwned
refuses 'a credential helper' git -C repo config credential.helper '!pwned'
refuses 'a gpg program' git -C repo config gpg.program pwned
refuses 'an extension' git -C repo config extensions.worktreeConfig true
refuses 'an upload-pack' git -C repo config remote.origin.uploadpack pwned
refuses 'a protocol allowance' git -C repo config protocol.ext.allow always
refuses 'an ext URL' git -C repo config remote.origin.url 'ext::sh -c pwned'
refuses 'a file URL' git -C repo config remote.origin.url /tmp/elsewhere
refuses 'a hook' sh -c 'printf "#!/bin/sh\n" >repo/.git/hooks/pre-commit'
refuses 'a hidden hook' sh -c 'touch repo/.git/hooks/.pre-push'
refuses 'a symlinked sample' sh -c 'ln -s /tmp/x repo/.git/hooks/evil.sample'
refuses 'a commondir' sh -c 'echo /tmp >repo/.git/commondir'
refuses 'a symlinked config' sh -c 'mv repo/.git/config repo/config && ln -s ../config repo/.git/config'
refuses 'a gitfile' sh -c 'mv repo/.git repo/.real && echo "gitdir: .real" >repo/.git'
refuses 'a symlinked hooks dir' sh -c 'rm -r repo/.git/hooks && ln -s /tmp repo/.git/hooks'
refuses 'a URL that is an option' git -C repo config remote.origin.url '-oProxyCommand=pwned@host:x'

submodule() {
  mkdir -p repo/.git/modules/sub/hooks repo/sub
  git init -q --bare repo/.git/modules/sub
  git --git-dir=repo/.git/modules/sub config core.bare false
  git --git-dir=repo/.git/modules/sub config core.worktree ../../../sub
  git --git-dir=repo/.git/modules/sub config remote.origin.url https://example.com/sub.git
}
fresh
submodule
git-repo-guard repo
refuses 'a submodule ssh command' eval 'submodule; git --git-dir=repo/.git/modules/sub config core.sshCommand pwned'
refuses 'a submodule config hook' eval 'submodule; git --git-dir=repo/.git/modules/sub config hook.x.command pwned'
refuses 'a nested submodule fsmonitor' eval 'submodule; git init -q --bare repo/.git/modules/sub/modules/deep; git --git-dir=repo/.git/modules/sub/modules/deep config core.fsmonitor pwned'
refuses 'a submodule hook' eval 'submodule; printf "#!/bin/sh\n" >repo/.git/modules/sub/hooks/post-checkout'
refuses 'a symlinked submodule' sh -c 'mkdir -p repo/.git/modules; ln -s /tmp repo/.git/modules/sub'
refuses 'a symlinked modules dir' sh -c 'ln -s /tmp repo/.git/modules'

# Without find, the modules scan fails, and a failed scan refuses instead of reading as empty.
mkdir -p no-find
for tool in bash git tr dirname mktemp rm; do
  ln -sf "$(command -v "$tool")" "no-find/$tool"
done
for setup in 'submodule' 'submodule; git --git-dir=repo/.git/modules/sub config core.sshCommand pwned'; do
  fresh
  eval "$setup"
  if PATH=$PWD/no-find bash "$script" repo 2>err; then
    echo "accepted .git/modules without being able to scan it ($setup)" >&2
    exit 1
  fi
  grep -q 'cannot scan' err
done
# The packaged guard brings its own find, whatever PATH it is started with.
guard=$(command -v git-repo-guard)
fresh
submodule
PATH=$PWD/no-find "$guard" repo
git --git-dir=repo/.git/modules/sub config core.sshCommand pwned
if PATH=$PWD/no-find "$guard" repo 2>err; then
  echo 'the packaged guard accepted a submodule ssh command with a bare PATH' >&2
  exit 1
fi
grep -q 'modules/sub/config sets core.sshcommand' err

if git-repo-guard 2>/dev/null; then
  echo 'accepted no arguments' >&2
  exit 1
fi
