# shellcheck shell=bash
# Invoked by host-switch.service. Jesse writes the inbox and the transient build directory.
set -euo pipefail

dir=$1
repo=$2
origin=$3
host=$4
repo_guard=$5
build_timeout=$6
system=$7
store=/nix/store
prepare_ref=refs/nix-land/prepare
prepared_root=$dir/prepared-system
receipt=$dir/prepared
uuid='[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'

as_jesse() { runuser -u jesse -- env HOME=/home/jesse GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 "$@"; }
git_as_jesse() { as_jesse timeout -k 5 60 git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }

# Claim the request with a rename before reading it. Run every operation on
# inbox paths as Jesse, including the bounded read if someone swaps in a FIFO.
# shellcheck disable=SC2016
if ! request=$(as_jesse timeout -k 1 5 bash -euc '
  claimed=$(mktemp -d -- "$1/.claimed.XXXXXXXX")
  trap '\''rm -rf -- "$claimed"'\'' EXIT
  mv -T -- "$1/request" "$claimed/request"
  [[ -f "$claimed/request" && ! -L "$claimed/request" ]]
  head -c 128 -- "$claimed/request"
' bash "$dir/inbox"); then
  echo 'host-switch: cannot read a regular request file' >&2
  exit 0
fi

id=${request%% *}
if [[ ! "$id" =~ ^$uuid$ ]]; then
  echo 'host-switch: malformed request ID' >&2
  exit 0
fi
commit=invalid

status() {
  local staged
  staged=$(mktemp -- "$dir/.status.XXXXXXXX")
  printf '%s %s %s %s\n' "$id" "$commit" "$1" "$2" >"$staged"
  chmod 0644 "$staged"
  mv -T -- "$staged" "$dir/status"
}

refuse() {
  echo "host-switch: $id: $2" >&2
  status refused "$1"
  exit 0
}

[[ $request =~ ^$uuid\ ([0-9a-f]{40})(\ (prepare|activate\ ($uuid)))?$ ]] ||
  refuse 2 'malformed request'
commit=${BASH_REMATCH[2]}
mode=${BASH_REMATCH[4]%% *}
preparation=${BASH_REMATCH[5]}
as_jesse timeout -k 5 60 "$repo_guard" "$repo" ||
  refuse 4 "could not verify $repo's Git config and hooks"

check_main() {
  local main
  main=$(git_as_jesse -C "$repo" rev-parse --verify refs/heads/main) ||
    refuse 3 "cannot resolve the head of main in $repo"
  [[ "$commit" == "$main" ]] || refuse 3 "$commit is not the head of main ($main)"
}

check_published() {
  local published
  # The fixed URL bypasses Jesse's Git config, which could rewrite its destination.
  published=$(cd / && GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
    timeout -k 5 60 git ls-remote "$origin" refs/heads/main) ||
    refuse 5 "cannot read main from $origin"
  published=${published%%[[:space:]]*}
  [[ "$published" == "$commit" ]] || refuse 6 "$commit is not main on $origin ($published); push it first"
}

build_dir=''
consume=''
cleanup() {
  if [[ -n $consume ]]; then
    rm -f -- "$receipt" "$prepared_root"
  fi
  if [[ -n $build_dir ]]; then
    rm -rf -- "$build_dir"
  fi
}
trap cleanup EXIT

failed() {
  status failed "$1"
  exit 0
}

valid_toplevel() {
  [[ $toplevel == "$store/"* &&
    ${toplevel#"$store/"} =~ ^[0-9abcdfghijklmnpqrsvwxyz]{32}-[A-Za-z0-9+._?=-]+$ &&
    -x $toplevel/bin/switch-to-configuration ]]
}

build() {
  local source="git+file://$repo?ref=$1&rev=$commit"
  local target=("$source#nixosConfigurations.$host.config.system.build.toplevel")
  if [[ $mode == prepare ]]; then
    # Force the existing host-check platform assertion and build the configured
    # toplevel in the same evaluation.
    target=(--expr "
      let
        flake = builtins.getFlake \"$source\";
        toplevel = flake.nixosConfigurations.\"$host\".config.system.build.toplevel;
        check = flake.checks.\"$system\".\"host-$host\";
      in
      assert check.drvPath == toplevel.drvPath;
      toplevel
    ")
  fi
  echo "host-switch: $id: building $commit"
  build_dir=$(mktemp -d -- "$dir/.build.XXXXXXXX") || failed "$?"
  chown jesse -- "$build_dir" || failed "$?"
  # Nix holds the output via this transient out-link until the service registers
  # its own GC root or sets the system profile. The service reads Nix's output,
  # never the symlink in the directory writable by the build user.
  toplevel=$(as_jesse timeout -k 5 "$build_timeout" nix build --max-jobs 1 --cores 4 \
    --pure-eval --no-update-lock-file --no-accept-flake-config --print-out-paths \
    --out-link "$build_dir/system" "${target[@]}") || failed "$?"
  valid_toplevel || failed 1
}

case $mode in
  prepare)
    [[ $(git_as_jesse -C "$repo" rev-parse --verify "$prepare_ref") == "$commit" ]] ||
      refuse 8 "$prepare_ref does not point at $commit"
    rm -f -- "$receipt" "$prepared_root" || failed "$?"
    consume=1
    build "$prepare_ref"
    # The service owns the only retained slot. Publish a receipt only once
    # the daemon has registered the private GC root for the built output.
    nix-store --realise "$toplevel" --add-root "$prepared_root" >/dev/null || failed "$?"
    printf '%s %s\n' "$id" "$commit" >"$receipt" || failed "$?"
    consume=''
    status prepared 0
    exit 0
    ;;
  activate)
    [[ -f $receipt && $(<"$receipt") == "$preparation $commit" ]] ||
      refuse 7 "preparation for $commit is missing or stale"
    toplevel=$(readlink -- "$prepared_root") ||
      refuse 7 "GC root for $commit is missing"
    valid_toplevel || refuse 7 "prepared system for $commit is unavailable"
    ;;
  '')
    check_main
    check_published
    build main
    ;;
esac

check_published
check_main
if [[ $mode == activate ]]; then
  consume=1
fi
echo "host-switch: $id: activating $commit"
if nix-env -p /nix/var/nix/profiles/system --set "$toplevel" &&
  "$toplevel/bin/switch-to-configuration" switch; then
  status 'done' 0
else
  status failed "$?"
fi
