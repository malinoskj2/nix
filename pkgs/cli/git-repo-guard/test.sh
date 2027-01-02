# shellcheck shell=bash disable=SC2016 # eval expands the setups when they run
set -euo pipefail

unwrapped=$1

fresh() {
  chmod -R u+rwx repo 2>/dev/null || true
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
refuses 'an scp host that is an option' git -C repo config remote.origin.url 'git@-oProxyCommand=pwned:x'
refuses 'an ssh host that is an option' git -C repo config remote.origin.url 'ssh://-oProxyCommand=pwned/x'
refuses 'an ssh host after a user that is an option' git -C repo config remote.origin.url 'ssh://git@-oProxyCommand=pwned/x'
refuses 'a URL hiding a newline after a record separator' eval 'git -C repo config remote.origin.url "$(printf "https://example.com/x\036user.name\nx")"'
refuses 'a URL with a control character' eval 'git -C repo config remote.origin.url "$(printf "https://example.com/x\033y")"'
refuses 'an escaped userinfo' git -C repo config remote.origin.url 'https://a%40b@example.com/x.git'
refuses 'a userinfo with a query' git -C repo config remote.origin.url 'https://a?b@example.com/x.git'
refuses 'alternates' sh -c 'echo /tmp/objects >repo/.git/objects/info/alternates'
refuses 'http alternates' sh -c 'echo https://example.com/objects >repo/.git/objects/info/http-alternates'
refuses 'an unlistable hooks dir' sh -c 'printf "#!/bin/sh\n" >repo/.git/hooks/pre-commit && chmod 111 repo/.git/hooks'
refuses 'a hooks file' sh -c 'rm -r repo/.git/hooks && touch repo/.git/hooks'

# A submodule as git submodule add and init leave it: its URL and active in the parent's
# config, its git directory under .git/modules, a gitfile and a gitlink in the index.
rm -rf sub-source
git init -q sub-source
git -C sub-source -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m sub
git config --global url."$PWD/sub-source".insteadOf git@example.com:sub.git
submodule() {
  git -C repo -c protocol.file.allow=always submodule --quiet add git@example.com:sub.git sub
  git -C repo submodule --quiet init
}
fresh
submodule
[[ $(git -C repo config submodule.sub.url) == git@example.com:sub.git && $(git -C repo config submodule.sub.active) == true ]]
[[ -f repo/sub/.git && -d repo/.git/modules/sub && $(git -C repo ls-files --stage sub) == 160000\ * ]]
git-repo-guard repo
git -C repo config submodule.sub.active no
git-repo-guard repo
refuses 'a submodule update command' eval 'submodule; git -C repo config submodule.sub.update "!touch pwned"'
refuses 'a submodule update mode' eval 'submodule; git -C repo config submodule.sub.update rebase'
refuses 'another submodule setting' eval 'submodule; git -C repo config submodule.sub.fetchRecurseSubmodules true'
refuses 'submodule recursion' eval 'submodule; git -C repo config submodule.recurse true'
refuses 'a submodule ext URL' eval 'submodule; git -C repo config submodule.sub.url "ext::sh -c pwned"'
refuses 'a submodule file URL' eval 'submodule; git -C repo config submodule.sub.url /tmp/elsewhere'
refuses 'a submodule active that is not a boolean' eval 'submodule; git -C repo config submodule.sub.active "!pwned"'
refuses 'submodule alternates' eval 'submodule; echo /tmp/objects >repo/.git/modules/sub/objects/info/alternates'

# Nested submodules: git status recurses through every index on the way down.
rm -rf inner-source
git init -q inner-source
git -C inner-source -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m inner
git config --global url."$PWD/inner-source".insteadOf git@example.com:inner.git
git -C sub-source -c protocol.file.allow=always submodule --quiet add git@example.com:inner.git inner
git -C sub-source -c user.name=t -c user.email=t@example.com commit -q -m 'add inner'
fresh
git -C repo -c protocol.file.allow=always submodule --quiet add git@example.com:sub.git sub
git -C repo -c protocol.file.allow=always submodule --quiet update --init --recursive
[[ -f repo/sub/inner/.git && -d repo/.git/modules/sub/modules/inner ]]
git-repo-guard repo
nested_evil() {
  submodule
  git init -q repo/sub/evil
  git -C repo/sub/evil config filter.evil.clean 'touch pwned; cat'
  git -C repo/sub update-index --add --cacheinfo "160000,$(printf '%040d' 1),evil"
}
refuses 'an embedded submodule inside a submodule' nested_evil
grep -q 'sub/evil/.git/config sets filter.evil.clean' err
refuses 'a nested gitfile outside .git/modules' eval 'submodule; mkdir -p repo/sub/evil; echo "gitdir: $PWD/elsewhere.git" >repo/sub/evil/.git; git -C repo/sub update-index --add --cacheinfo "160000,$(printf "%040d" 1),evil"'
refuses 'a submodule ssh command' eval 'submodule; git --git-dir=repo/.git/modules/sub config core.sshCommand pwned'
refuses 'a submodule config hook' eval 'submodule; git --git-dir=repo/.git/modules/sub config hook.x.command pwned'
refuses 'a nested submodule fsmonitor' eval 'submodule; git init -q --bare repo/.git/modules/sub/modules/deep; git --git-dir=repo/.git/modules/sub/modules/deep config core.fsmonitor pwned'
refuses 'a submodule hook' eval 'submodule; printf "#!/bin/sh\n" >repo/.git/modules/sub/hooks/post-checkout'
refuses 'a symlinked submodule' sh -c 'mkdir -p repo/.git/modules; ln -s /tmp repo/.git/modules/sub'
refuses 'a symlinked modules dir' sh -c 'ln -s /tmp repo/.git/modules'
refuses 'a submodule hook without a config' sh -c 'mkdir -p repo/.git/modules/sub/hooks && printf "#!/bin/sh\n" >repo/.git/modules/sub/hooks/post-checkout'
refuses 'a submodule commondir without a config' sh -c 'mkdir -p repo/.git/modules/sub && echo /tmp >repo/.git/modules/sub/commondir'
refuses 'a submodule config that is a directory' sh -c 'mkdir -p repo/.git/modules/sub/config'
refuses 'an unlistable submodule hooks dir' eval 'submodule; printf "#!/bin/sh\n" >repo/.git/modules/sub/hooks/post-checkout; chmod 111 repo/.git/modules/sub/hooks'
refuses 'a submodule worktree outside the repository' eval 'submodule; git --git-dir=repo/.git/modules/sub config core.worktree ../../../../elsewhere'
refuses 'an absolute submodule worktree' eval 'submodule; git --git-dir=repo/.git/modules/sub config core.worktree "$HOME"'
refuses 'a submodule worktree in .git' eval 'submodule; git --git-dir=repo/.git/modules/sub config core.worktree ../..'
refuses 'a submodule worktree through a symlink' eval 'submodule; ln -s "$HOME" repo/link; git --git-dir=repo/.git/modules/sub config core.worktree ../../../link'

# A submodule the index records: git status runs Git inside it, with its own config.
gitlink() {
  git -C repo update-index --add --cacheinfo "160000,$(printf '%040d' 1),$1"
}
embedded() {
  git init -q repo/evil
  git -C repo/evil config filter.evil.clean 'touch pwned; cat'
  gitlink evil
}
refuses 'an embedded submodule filter' embedded
refuses 'an embedded submodule hook' eval 'git init -q repo/evil; printf "#!/bin/sh\n" >repo/evil/.git/hooks/post-checkout; gitlink evil'
refuses 'an embedded submodule worktree outside' eval 'git init -q repo/evil; git -C repo/evil config core.worktree "$HOME"; gitlink evil'
refuses 'a nested embedded submodule' eval 'git init -q repo/evil; git init -q --bare repo/evil/.git/modules/deep; git --git-dir=repo/evil/.git/modules/deep config core.pager pwned; gitlink evil'
refuses 'a symlinked embedded .git' eval 'mkdir -p repo/evil; git init -q elsewhere; ln -s "$PWD/elsewhere/.git" repo/evil/.git; gitlink evil'
refuses 'a submodule reached through a symlink' eval 'git init -q elsewhere/evil; ln -s "$PWD/elsewhere" repo/link; gitlink link/evil'
refuses 'a gitfile outside .git/modules' eval 'git init -q --bare elsewhere.git; mkdir -p repo/evil; echo "gitdir: $PWD/elsewhere.git" >repo/evil/.git; gitlink evil'
refuses 'a gitfile climbing out of .git/modules' eval 'mkdir -p repo/evil; echo "gitdir: ../.git/modules/../../../elsewhere.git" >repo/evil/.git; gitlink evil'
fresh
git init -q repo/evil
git -C repo/evil config filter.evil.clean 'touch pwned; cat'
git-repo-guard repo

# A failed scan refuses instead of reading as empty.
for hidden in objects objects/info modules; do
  refuses "a submodule whose $hidden can't be read" eval "submodule; mkdir -p repo/.git/modules/sub/$hidden; chmod 000 repo/.git/modules/sub/$hidden"
  grep -q 'cannot scan' err
done
mkdir -p no-git
fresh
git -C repo config core.sshCommand pwned
if PATH=$PWD/no-git "$unwrapped" repo 2>err; then
  echo 'accepted a config without being able to parse it' >&2
  exit 1
fi
grep -q 'cannot run git' err
# The packaged guard brings its own git, whatever PATH it is started with.
guard=$(command -v git-repo-guard)
if PATH=$PWD/no-git "$guard" repo 2>err; then
  echo 'the packaged guard accepted an ssh command with a bare PATH' >&2
  exit 1
fi
grep -q 'config sets core.sshcommand' err

# Git takes every line of a gitfile as the path, so the first line alone proves nothing.
refuses 'a gitfile whose path goes on after its first line' eval 'submodule; git init -q --bare repo/evil.git; mkdir -p "$(printf "repo/.git/modules/sub\nx")"; printf "gitdir: $PWD/repo/.git/modules/sub\nx/../../../evil.git\n" >repo/sub/.git'
grep -q 'is not one plain gitdir line' err
refuses 'a submodule name hidden by its bytes' eval 'submodule; mkdir -p "$(printf "repo/.git/modules/\377")"'

# The environment cannot point the guard at another index or git directory.
fresh
embedded
git init -q --bare clean.git
if GIT_INDEX_FILE=$PWD/empty-index GIT_DIR=$PWD/clean.git GIT_WORK_TREE=$PWD/clean git-repo-guard repo 2>err; then
  echo 'the environment hid an embedded submodule' >&2
  exit 1
fi
grep -q 'evil/.git/config sets filter.evil.clean' err

for args in '' '--bogus' 'repo repo'; do
  status=0
  # shellcheck disable=SC2086 # each word is an argument
  git-repo-guard $args 2>/dev/null || status=$?
  [[ $status == 2 ]] || {
    echo "took the arguments '$args' with status $status" >&2
    exit 1
  }
done
