#!/usr/bin/env bash
set -euo pipefail

export HOME=$PWD/home GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME"

allowed=pkgs/secret/secret-unlock.mts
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
scan "identifiers at another path" "$elsewhere" "$identifiers" refused
scan "identifiers in a sibling directory file" "pkgs/secret/sub/secret-unlock.mts" "$identifiers" refused
scan "identifiers in another mts file" "pkgs/secret/secret.mts" "$identifiers" refused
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

gate_bin=$(command -v betterleaks-pre-push)
gate_no_lfs_bin=$(command -v betterleaks-pre-push-no-lfs)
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
  grep -q 'betterleaks pre-push: 1 commit(s) clean' ../lfs-push.log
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

# Normal repo without core.hooksPath: git-lfs repo hooks (post-commit/post-checkout/post-merge/pre-push)
# still work alongside hook.betterleaks-push-gate, and secret pushes are still refused.
rm -rf lock-repo lock-remote.git
git init --bare -q lock-remote.git
git init -q lock-repo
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
  git push -u origin main >../lock-push.log 2>&1
  grep -q 'betterleaks pre-push: 2 commit(s) clean' ../lock-push.log
  [[ -n $(find ../lock-remote.git/lfs/objects -type f) ]]
  printf '%s\n' "$awskey" >secret.ts
  git add secret.ts
  git commit -qm "add secret"
  if git push origin main >../lock-secret.log 2>&1; then
    printf 'FAIL secret commit was not refused alongside repo-local git-lfs hooks\n' >&2
    exit 1
  fi
)
printf 'ok repo-local lfs hooks run alongside config hook and secret push is refused\n'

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
