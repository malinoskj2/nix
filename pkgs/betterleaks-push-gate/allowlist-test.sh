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
