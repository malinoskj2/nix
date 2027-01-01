#!/usr/bin/env bash
set -euo pipefail

export HOME=$PWD/home GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME"

allowed=pkgs/cli/secret/secret-unlock.mts
elsewhere=pkgs/other/secret-unlock.mts
pw="pass""word"
quote="'"
call='this.#new'"${pw^}"'()'
identifiers="function deriveKey(${pw}: Buffer, salt: Buffer) {}
const ${pw} = ${call}
let ${pw}: Buffer
${pw} = ${call}"
literal="const ${pw} = ${quote}hunter2$(printf 'hunter2%.0s' 1 2)${quote}"
hex="const ${pw} = ${quote}$(printf 'a1b2c3d4%.0s' 1 2 3 4 5 6)${quote}"
awskey="const key = ${quote}AKIA$(printf 'QYLPMN5HHH')FPZAM1${quote}"
other="const ${pw} = this.#other${pw^}()"
trailing="${pw}: Buffer, ${pw}: \"$(printf 'hunter2%.0s' 1 2 3)\""
ghtoken="${pw}: Buffer, const t = ${quote}ghp_$(printf 'aB3dE5gH7j%.0s' 1 2 3 4)aB3dE5${quote}"
trailing_aws="${pw}: Buffer, ${awskey}"

scan() {
  local name=$1 path=$2 content=$3
  rm -rf repo
  git init -q repo
  mkdir -p "repo/$(dirname "$path")"
  printf '%s\n' "$content" >"repo/$path"
  git -C repo add .
  git -C repo commit -qm fixture
  local oid
  oid=$(git -C repo rev-parse HEAD)
  if (cd repo && printf 'refs/heads/main %s refs/heads/main %s\n' "$oid" "$(printf '0%.0s' $(seq 40))" |
    betterleaks-pre-push origin url) >log 2>&1; then
    result=clean
  else
    result=refused
  fi
  if [[ $result != "$4" ]]; then
    printf 'FAIL %s: expected %s, got %s\n' "$name" "$4" "$result" >&2
    cat log >&2
    exit 1
  fi
  printf 'ok %s (%s)\n' "$name" "$result"
}

scan "identifiers at the allowed path" "$allowed" "$identifiers" clean
scan "identifiers at the path in older commits" "pkgs/secret/secret-unlock.mts" "$identifiers" clean
scan "identifiers at another path" "$elsewhere" "$identifiers" refused
scan "identifiers in a sibling directory file" "pkgs/cli/secret/sub/secret-unlock.mts" "$identifiers" refused
scan "identifiers in another mts file" "pkgs/cli/secret/secret.mts" "$identifiers" refused
scan "string literal at the allowed path" "$allowed" "$literal" refused
scan "hex literal at the allowed path" "$allowed" "$hex" refused
scan "identifiers beside a literal at the allowed path" "$allowed" "$identifiers
$literal" refused
scan "other assignment at the allowed path" "$allowed" "$other" refused
scan "other assignment elsewhere" "$elsewhere" "$other" refused
scan "secret after an allowed identifier on one line" "$allowed" "$trailing" refused
scan "GitHub token after an allowed identifier" "$allowed" "$ghtoken" refused
scan "AWS-style key after an allowed identifier" "$allowed" "$trailing_aws" refused
scan "AWS-style key at the allowed path" "$allowed" "$awskey" refused
scan "AWS-style key elsewhere" "$elsewhere" "$awskey" refused

for words in '--help --help' '-h url' 'origin -h'; do
  # shellcheck disable=SC2086
  if betterleaks-pre-push $words </dev/null >log 2>&1; then
    printf 'FAIL the gate passed without scanning for: %s\n' "$words" >&2
    exit 1
  fi
done
printf 'ok a remote named like a help option is refused\n'

gate_bin=$(command -v betterleaks-pre-push)
gate_no_lfs_bin=$GATE_NO_LFS
git_lfs_bin=$(command -v git-lfs)

lfs_config=$PWD/lfs-gitconfig
cat >"$lfs_config" <<EOF
[init]
  defaultBranch = main
[filter "lfs"]
  clean = $git_lfs_bin clean -- %f
  smudge = $git_lfs_bin smudge -- %f
  process = $git_lfs_bin filter-process
  required = true
[hook "betterleaks-push-gate"]
  event = pre-push
  command = $gate_bin
EOF

export GIT_CONFIG_GLOBAL=$lfs_config

rm -rf lfs-remote.git lfs-repo lfs-clone lfs-custom-hooks
mkdir -p lfs-custom-hooks
# A custom pre-push hook prevents git-lfs from installing its own, so only betterleaks-pre-push runs LFS.
printf '#!/bin/sh\nexit 0\n' >lfs-custom-hooks/pre-push
chmod +x lfs-custom-hooks/pre-push
git init --bare -q lfs-remote.git
git init -q lfs-repo
(
  cd lfs-repo
  # Point core.hooksPath at a directory without git-lfs hooks so only betterleaks-pre-push runs.
  git config core.hooksPath "$PWD/../lfs-custom-hooks"
  git remote add origin "file://$PWD/../lfs-remote.git"
  printf '*.bin filter=lfs diff=lfs merge=lfs -text\n' >.gitattributes
  printf 'hello lfs payload\n' >asset.bin
  git add .gitattributes asset.bin
  git commit -qm "add lfs asset"

  pointer=$(git show HEAD:asset.bin)
  grep -q '^version https://git-lfs.github.com/spec/v1$' <<<"$pointer"
  grep -q '^oid sha256:' <<<"$pointer"

  git push -u origin main >../lfs-push.log 2>&1
  grep -q 'betterleaks-pre-push: 1 commit(s) clean' ../lfs-push.log
  [[ -n $(find ../lfs-remote.git/lfs/objects -type f) ]]
)
git clone -q "file://$PWD/lfs-remote.git" lfs-clone
[[ $(cat lfs-clone/asset.bin) == "hello lfs payload" ]]
printf 'ok lfs push runs betterleaks and uploads lfs object\n'

# A secret in an LFS commit must be refused before betterleaks-pre-push runs git-lfs.
(
  cd lfs-repo
  printf 'secret-linked payload\n' >leaked.bin
  printf '%s\n' "$awskey" >secret.ts
  git add leaked.bin secret.ts
  git commit -qm "add secret with lfs file"
  leaked_oid=$(git show HEAD:leaked.bin | sed -n 's/^oid sha256://p')
  [[ -n $leaked_oid ]]
  if git push origin main >../lfs-secret.log 2>&1; then
    printf 'FAIL secret commit with LFS file was not refused\n' >&2
    cat ../lfs-secret.log >&2
    exit 1
  fi
  if find ../lfs-remote.git/lfs/objects -name "$leaked_oid" | grep -q .; then
    printf 'FAIL LFS object was uploaded despite Betterleaks refusal\n' >&2
    exit 1
  fi
  git reset --hard -q HEAD~1
)
printf 'ok secret commit refuses push before lfs upload\n'

# Multi-ref push (new branch + deletion) replays full stdin and uploads LFS objects.
(
  cd lfs-repo
  git checkout -q -b throwaway
  git push -q origin throwaway
  git checkout -q main
  git checkout -q -b feature
  printf 'feature lfs payload\n' >feature.bin
  git add feature.bin
  git commit -qm "add feature lfs asset"
  feature_oid=$(git show HEAD:feature.bin | sed -n 's/^oid sha256://p')
  git push origin feature :throwaway >../lfs-multiref.log 2>&1
  find ../lfs-remote.git/lfs/objects -name "$feature_oid" | grep -q .
)
printf 'ok multi-ref push preserves stdin for both betterleaks and git-lfs\n'

# Normal repo without core.hooksPath: git-lfs's repo hooks (post-checkout/post-commit/post-merge) keep
# working, and its pre-push hook, which git runs even after the gate refuses, is replaced before the scan.
rm -rf lock-repo lock-remote.git
git init --bare -q lock-remote.git
git init -q lock-repo
lfs_pre_push_runs() { grep -c 'run_command: git-lfs pre-push' "$1" || true; }
(
  cd lock-repo
  git remote add origin "file://$PWD/../lock-remote.git"
  git commit --allow-empty -qm "initial"
  git lfs install --local --skip-smudge >/dev/null
  git lfs track --lockable "*.lockbin" >/dev/null
  printf 'locked content\n' >item.lockbin
  git add .gitattributes item.lockbin
  git commit -qm "add lockable asset"
  [[ ! -w item.lockbin ]]
  git checkout -q HEAD~1
  git checkout -q main
  [[ ! -w item.lockbin ]]
  grep -q '^git lfs pre-push "$@"$' .git/hooks/pre-push

  printf 'secret lfs payload\n' >leaked.lockbin
  printf '%s\n' "$awskey" >secret.ts
  git add leaked.lockbin secret.ts
  git commit -qm "add secret"
  if GIT_TRACE=1 git push -u origin main >../lock-secret.log 2>&1; then
    printf 'FAIL secret commit was not refused alongside repo-local git-lfs hooks\n' >&2
    exit 1
  fi
  if [[ -n $(find ../lock-remote.git -path '*/lfs/objects/*' -type f) ]]; then
    printf 'FAIL the repo pre-push hook uploaded LFS objects after the gate refused\n' >&2
    cat ../lock-secret.log >&2
    exit 1
  fi
  [[ $(lfs_pre_push_runs ../lock-secret.log) == 0 ]]
  grep -q 'Written by betterleaks-push-gate' .git/hooks/pre-push
  git reset --hard -q HEAD~1
  rm -f leaked.lockbin

  printf 'more locked content\n' >second.lockbin
  git add second.lockbin
  git commit -qm "add second lockable asset"
  git checkout -q HEAD~1
  git checkout -q main
  [[ ! -w second.lockbin ]]
  git lfs track "*.other" >/dev/null
  git lfs fsck >/dev/null
  grep -q 'Written by betterleaks-push-gate' .git/hooks/pre-push

  GIT_TRACE=1 git push -u origin main >../lock-push.log 2>&1
  grep -q 'betterleaks-pre-push: 3 commit(s) clean' ../lock-push.log
  [[ $(lfs_pre_push_runs ../lock-push.log) == 1 ]]
  [[ $(find ../lock-remote.git/lfs/objects -type f | wc -l) == 2 ]]

  # Without the gate configured, the replacement hook uploads LFS objects itself.
  printf 'ungated payload\n' >third.lockbin
  git add third.lockbin
  git commit -qm "add third lockable asset"
  GIT_TRACE=1 git -c hook.betterleaks-push-gate.enabled=false push origin main >../lock-ungated.log 2>&1
  [[ $(lfs_pre_push_runs ../lock-ungated.log) == 1 ]]
  [[ $(find ../lock-remote.git/lfs/objects -type f | wc -l) == 3 ]]
)
printf 'ok repo-local lfs pre-push hook is replaced, uploads only after the scan, and stays replaced\n'

# core.hooksPath: the hook is replaced where git looks for it.
rm -rf hookspath-repo hookspath-remote.git
git init --bare -q hookspath-remote.git
git init -q hookspath-repo
(
  cd hookspath-repo
  git config core.hooksPath githooks
  git remote add origin "file://$PWD/../hookspath-remote.git"
  git lfs track "*.bin" >/dev/null
  printf 'hookspath payload\n' >a.bin
  git add .gitattributes a.bin
  git commit -qm "add lfs asset"
  grep -q '^git lfs pre-push "$@"$' githooks/pre-push
  printf '%s\n' "$awskey" >secret.ts
  git add secret.ts
  git commit -qm "add secret"
  if git push origin main >../hookspath-secret.log 2>&1; then
    printf 'FAIL secret commit was not refused with core.hooksPath\n' >&2
    exit 1
  fi
  [[ -z $(find ../hookspath-remote.git -path '*/lfs/objects/*' -type f) ]]
  grep -q 'Written by betterleaks-push-gate' githooks/pre-push
)
printf 'ok lfs pre-push hook under core.hooksPath is replaced before the scan\n'

# A pre-push hook that does more than run git-lfs is left alone.
rm -rf custom-hook-repo
git init -q custom-hook-repo
(
  cd custom-hook-repo
  printf '#!/bin/sh\necho custom\ngit lfs pre-push "$@"\n' >.git/hooks/pre-push
  chmod +x .git/hooks/pre-push
  cp .git/hooks/pre-push ../custom-hook.orig
  git commit --allow-empty -qm "initial"
  oid=$(git rev-parse HEAD)
  printf 'refs/heads/main %s refs/heads/main %040d\n' "$oid" 0 | "$gate_bin" origin url >../custom-hook.log 2>&1
  cmp .git/hooks/pre-push ../custom-hook.orig
)
printf 'ok a custom pre-push hook is left alone\n'

# Without git-lfs on PATH, non-LFS repos still pass cleanly.
rm -rf nolfs-repo
GIT_CONFIG_GLOBAL=/dev/null git init -q nolfs-repo
(
  cd nolfs-repo
  printf 'plain text\n' >readme.txt
  GIT_CONFIG_GLOBAL=/dev/null git add readme.txt
  GIT_CONFIG_GLOBAL=/dev/null git commit -qm "plain commit"
  oid=$(GIT_CONFIG_GLOBAL=/dev/null git rev-parse HEAD)
  printf 'refs/heads/main %s refs/heads/main %040d\n' "$oid" 0 |
    env PATH=/nonexistent GIT_CONFIG_GLOBAL=/dev/null "$gate_no_lfs_bin" origin url >../nolfs.log 2>&1
)
printf 'ok non-lfs repo passes when git-lfs is absent\n'

# Under orca-host-git, untrusted .git/config lfs.customtransfer must never execute on the host.
(
  cd lfs-repo
  pwn=$PWD/../orca-lfs-pwned
  rm -f "$pwn"
  git config lfs.standalonetransferagent evil
  git config lfs.customtransfer.evil.path /bin/sh
  git config lfs.customtransfer.evil.args "-c \"touch $pwn\""
  oid=$(git rev-parse HEAD)
  if printf 'refs/heads/feature %s refs/heads/feature %040d\n' "$oid" 0 |
    ORCA_HOST_GIT_PRE_PUSH_COUNT=1 "$gate_bin" origin "file://$PWD/../lfs-remote.git" >../orca-lfs.log 2>&1; then
    printf 'FAIL orca-host-git LFS push should have been refused\n' >&2
    exit 1
  fi
  if [[ -e $pwn ]]; then
    printf 'FAIL orca-host-git executed untrusted lfs.customtransfer\n' >&2
    exit 1
  fi
)
printf 'ok orca-host-git refuses lfs push without running repo git-lfs config\n'
