# shellcheck shell=bash
# Needs a Nix daemon and the iets-classic nix that home runs, so it runs by hand rather than in a build:
#   bash pkgs/services/host-switch/real-nix-test.sh "$(nix build --no-link --print-out-paths '.#host-switch.workspace')"
# That tests the Blood client, which takes blood on PATH. Without an argument it tests the Bash one.
# The client and the service are the real ones. Only root's commands, activation among them, are stubs.
set -euo pipefail

src=$(cd -- "$(dirname -- "$0")" && pwd)
workspace=${1:-}
root=$(mktemp -d "${TMPDIR:-/tmp}/host-switch-real.XXXXXX")
trap 'chmod -R u+w "$root"; rm -rf "$root"' EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null HOME=$root/home TMPDIR=$root/tmp
export HOST_SWITCH_NPROC=4 HOST_SWITCH_TIMEOUT=300 HOST_SWITCH_CGROUP_ROOT=$root/no-cgroup
mkdir -p "$HOME" "$TMPDIR" "$root"/{run/inbox,stubs,state/nix.git}
touch "$root/run/client.lock" "$root/run/marker"
repo=$root/repo
fail() {
  echo "real-nix-test: $*" >&2
  tail -n 40 "$root/service.log" "$root/client.log" >&2
  exit 1
}

git init --quiet --initial-branch=main "$repo"
jq '{nodes: {nixpkgs: .nodes[.nodes.root.inputs.nixpkgs], root: {inputs: {nixpkgs: "nixpkgs"}}}, root: "root", version}' \
  "$src/../../../flake.lock" >"$repo/flake.lock"
cat >"$repo/flake.nix" <<NIX
{
  inputs.nixpkgs.url = "$(jq -r '.nodes.nixpkgs.original | "github:\(.owner)/\(.repo)/\(.ref)"' "$repo/flake.lock")";
  outputs = { self, nixpkgs }: let
    system = nixpkgs.legacyPackages.x86_64-linux.runCommand "host-switch-fixture" { } ''
      mkdir -p \$out/bin
      printf '#!/bin/sh\necho %s\n' "\${nixpkgs.lib.fileContents ./content}" >\$out/bin/switch-to-configuration
      chmod +x \$out/bin/switch-to-configuration
    '';
  in {
    nixosConfigurations.home.config.system.build.toplevel = system;
    checks.x86_64-linux.host-home = system;
  };
}
NIX
commit() {
  echo "$1" >"$repo/content"
  git -C "$repo" add -A
  git -C "$repo" -c user.name=fixture -c user.email=fixture@example.invalid commit --quiet -m "$1"
  commit=$(git -C "$repo" rev-parse HEAD)
  git -C "$repo" update-ref refs/nix-land/prepare "$commit"
  git -C "$repo" push --quiet "$root/origin" main
}
git init --quiet --bare --initial-branch=main "$root/origin"

if [[ -n $workspace ]]; then
  cp -r --no-preserve=mode -- "$workspace" "$root/workspace"
  sed -i -e "s|\"/home/jesse/nix\"|\"$repo\"|" -e "s|\"/run/host-switch\"|\"$root/run\"|" \
    -e "s|\"/etc/host-switch/expected-derivation-v1\"|\"$root/run/marker\"|" "$root/workspace/host-switch/src/paths.blood"
  (cd "$root/workspace/host-switch" && blood build -o "$root/client-program") >&2
  printf 'exec %q "$@"\n' "$root/client-program" >"$root/client"
else
  sed -e "s|^dir=.*|dir=$root/run|" -e "s|^repo=.*|repo=$repo|" -e "s|^marker=.*|marker=$root/run/marker|" \
    "$src/host-switch.sh" >"$root/client"
fi
{
  cat "$src/../nix-land/build-budget.sh"
  sed "s|HOME=/home/jesse |HOME=$HOME |" "$src/service.sh"
} >"$root/service"
printf '#!%s\nshift 3\nexec "$@"\n' "$BASH" >"$root/stubs/runuser"
printf '#!%s\n' "$BASH" >"$root/stubs/chown"
# shellcheck disable=SC2016
printf '#!%s\n"${@: -1}/bin/switch-to-configuration" >>%s\n' "$BASH" "$root/activated" >"$root/stubs/nix-env"
chmod +x "$root"/stubs/*
PATH=$root/stubs:$PATH
touch "$root/activated"

# Runs the client with these arguments against one run of the service, and gives the client's status.
switch() {
  local client
  bash "$root/client" "$@" >"$root/client.out" 2>"$root/client.log" &
  client=$!
  until [[ -e $root/run/inbox/request ]]; do
    kill -0 "$client" 2>/dev/null || break
    sleep .1
  done
  bash "$root/service" "$root/run" "$repo" "$root/origin" home "$(command -v true)" 600 x86_64-linux "$root/state/nix.git" \
    >"$root/service.log" 2>&1
  wait "$client"
}
derivation() {
  nix eval --raw --pure-eval "git+file://$1?ref=$2&rev=$commit#nixosConfigurations.home.config.system.build.toplevel.drvPath" 2>/dev/null
}

commit direct
switch --expect "$commit" || fail 'a direct switch failed'
grep -q 'falling back to nix: IETS_NIX_FALLBACK is always' "$root/service.log" || fail 'the service did not run real Nix through iets'
[[ $(<"$root/activated") == direct ]] || fail 'a direct switch activated something else'

commit prepared
expected=$(derivation "$repo" main)
switch --prepare "$commit" "$expected" || fail 'a preparation failed'
switch --activate-prepared "$commit" "$(<"$root/client.out")" || fail 'an activation failed'
[[ $(<"$root/activated") == $'direct\nprepared' ]] || fail 'an activation activated something else'

before=$(<"$root/activated")
commit reviewed
blob=$(git -C "$repo" rev-parse HEAD:content)
expected=$(derivation "$repo" main)
other=$(echo tampered | git -C "$repo" hash-object -w --stdin)
objects=$repo/.git/objects
chmod u+w "$objects/${blob:0:2}/${blob:2}"
cp "$objects/${other:0:2}/${other:2}" "$objects/${blob:0:2}/${blob:2}"
if [[ $(HOME=$root/fresh derivation "$repo" main) != "$expected" ]]; then
  echo 'real-nix-test: iets still evaluates a tampered object in the shared repository'
else
  echo 'real-nix-test: iets no longer evaluates a tampered object; see IETS_NIX_FALLBACK in docs/updating.md'
fi
for request in "--prepare $commit $expected" "--expect $commit"; do
  read -ra request <<<"$request"
  if switch "${request[@]}"; then fail "${request[0]} accepted a tampered object"; fi
done
[[ $(<"$root/activated") == "$before" ]] || fail 'a tampered commit was activated'
echo 'real-nix-test: ok'
