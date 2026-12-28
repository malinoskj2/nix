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
source_repo=$8
store=/nix/store
prepare_ref=refs/nix-land/prepare
source_ref=refs/heads/source
prepared_root=$dir/prepared-system
receipt=$dir/prepared
uuid='[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
drv="$store/[0-9abcdfghijklmnpqrsvwxyz]{32}-[A-Za-z0-9+._?=-]+\\.drv"

as_jesse() { runuser -u jesse -- env HOME=/home/jesse GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 "$@"; }
# Fetching a private flake input needs the key in Jesse's session agent. Real Nix checks the hash
# of every Git object it reads, and iets doesn't.
nix_as_jesse() {
  local uid
  uid=$(id -u jesse) || return
  as_jesse env SSH_AUTH_SOCK="/run/user/$uid/ssh-agent" GIT_SSH_COMMAND='ssh -o BatchMode=yes' \
    IETS_NIX_FALLBACK=always "$@"
}
git_as_jesse() { as_jesse timeout -k 5 60 git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
# Housekeeping stays in the foreground: systemd kills whatever outlives this script.
git_in_source() {
  as_jesse timeout -k 5 300 git -c core.hooksPath=/dev/null -c core.fsmonitor=false \
    -c transfer.fsckObjects=true -c gc.autoDetach=false -c maintenance.autoDetach=false \
    --git-dir="$source_repo" "$@"
}

# Claim the request with a rename before reading it. Run every operation on
# inbox paths as Jesse, including the bounded read if someone swaps in a FIFO.
# shellcheck disable=SC2016
if ! request=$(as_jesse timeout -k 1 5 bash -euc '
  claimed=$(mktemp -d -- "$1/.claimed.XXXXXXXX")
  trap '\''rm -rf -- "$claimed"'\'' EXIT
  mv -T -- "$1/request" "$claimed/request"
  [[ -f "$claimed/request" && ! -L "$claimed/request" ]]
  head -c 512 -- "$claimed/request"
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

[[ $request =~ ^$uuid\ ([0-9a-f]{40})\ ((switch|prepare)\ ($drv)|activate\ ($uuid))$ ]] ||
  refuse 2 'malformed request'
commit=${BASH_REMATCH[2]}
mode=${BASH_REMATCH[4]:-activate}
expected_drv=${BASH_REMATCH[5]}
preparation=${BASH_REMATCH[6]}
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

# An empty directory is one tmpfiles just created. Anything else must already be a whole repository
# of its own.
check_source_repo() {
  local borrowed
  [[ -d $source_repo && ! -L $source_repo ]] || refuse 9 "the host-only repository $source_repo is missing"
  if [[ -z $(ls -A -- "$source_repo") ]]; then
    git_in_source init --quiet --bare --template= --initial-branch="${source_ref#refs/heads/}" \
      --object-format=sha1 --ref-format=files ||
      refuse 9 "cannot initialize the host-only repository $source_repo"
  fi
  for borrowed in commondir objects/info/alternates; do
    if [[ -e $source_repo/$borrowed || -L $source_repo/$borrowed ]]; then
      refuse 9 "the host-only repository $source_repo borrows from another one through $borrowed"
    fi
  done
  if [[ -L $source_repo/objects || $(git_in_source rev-parse --is-bare-repository) != true ]] ||
    ! git_in_source fsck --full --no-dangling --no-progress; then
    refuse 9 "the host-only repository $source_repo is broken"
  fi
}

# Sandboxes can replace objects in $repo at any time, so nothing is evaluated from it. The fetch
# names each object it receives by hashing it, and fails unless they add up to the commit.
fetch_source() {
  check_source_repo
  if ! git_in_source fetch --quiet --no-tags --no-write-fetch-head --no-recurse-submodules \
    "$repo" "+$commit:$source_ref" ||
    [[ $(git_in_source rev-parse --verify "$source_ref^{commit}") != "$commit" ]]; then
    refuse 10 "cannot copy $commit from $repo with every object's hash intact"
  fi
}

build_dir=''
errors=''
consume=''
cleanup() {
  if [[ -n $errors ]]; then rm -f -- "$errors"; fi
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
  local source="git+file://$source_repo?ref=$source_ref&rev=$commit"
  # These paths and the processor count come from the service environment, never the inbox.
  # shellcheck disable=SC2034
  local meminfo=${HOST_SWITCH_MEMINFO:-/proc/meminfo}
  # shellcheck disable=SC2034
  local cgroup_root=${HOST_SWITCH_CGROUP_ROOT:-/sys/fs/cgroup}
  local threads=${HOST_SWITCH_NPROC:-$(nproc)}
  local before rc started=$SECONDS remaining=$build_timeout drvs toplevel_drv check_drv
  echo "host-switch: $id: building $commit"
  build_dir=$(mktemp -d -- "$dir/.build.XXXXXXXX") || failed "$?"
  chown jesse -- "$build_dir" || failed "$?"
  # One evaluation gives the derivation to compare and to build. getFlake refuses an incomplete
  # lock file, and --expr skips Nix's evaluation cache. Reading host-<host> forces the platform
  # assertion of the host checks.
  drvs=$(nix_as_jesse timeout -k 5 "$remaining" nix eval --raw --pure-eval --expr "
    let flake = builtins.getFlake \"$source\"; in
    flake.nixosConfigurations.$host.config.system.build.toplevel.drvPath + \" \" +
    flake.checks.$system.host-$host.drvPath") || failed "$?"
  read -r toplevel_drv check_drv <<<"$drvs"
  if [[ -z $toplevel_drv || $toplevel_drv != "$check_drv" ]]; then
    echo "host-switch: $id: checks.$system.host-$host ($check_drv) does not match toplevel ($toplevel_drv)" >&2
    failed 1
  fi
  [[ $toplevel_drv == "$expected_drv" ]] ||
    refuse 11 "$commit evaluates to $toplevel_drv, not the expected $expected_drv"
  # Without a root, automatic garbage collection could delete the derivation before a retry.
  nix_as_jesse timeout -k 5 60 nix build --out-link "$build_dir/derivation" "$toplevel_drv" || failed "$?"
  remaining=$((build_timeout - (SECONDS - started)))
  ((remaining > 0)) || failed 124
  # Nix holds the output via this transient out-link until the service registers
  # its own GC root or sets the system profile. The service reads Nix's output,
  # never the symlink in the directory writable by the build user.
  # shellcheck disable=SC2154
  if read_memory && [[ -z $short ]]; then
    build_budget 1 "$threads"
  else
    echo "host-switch: $id: $short; using four cores" >&2
    cores=4
  fi
  # Only root can replace this file. Never read diagnostics from build_dir.
  errors=$(mktemp -- "$dir/.errors.XXXXXXXX") || failed "$?"
  while :; do
    echo "host-switch: $id: --max-jobs 1 --cores $cores"
    before=''
    if ((cores > 4)); then before=$(oom_count); fi
    if toplevel=$(nix_as_jesse timeout -k 5 "$remaining" nix build --max-jobs 1 --cores "$cores" \
      --print-out-paths --out-link "$build_dir/system" "$toplevel_drv^out" 2>"$errors"); then
      cat "$errors" >&2
      break
    else
      rc=$?
    fi
    cat "$errors" >&2
    remaining=$((build_timeout - (SECONDS - started)))
    if ((cores == 4 || rc == 124 || remaining <= 0)) || ! hit_memory_limit "$before" "$errors"; then
      failed "$rc"
    fi
    echo "host-switch: $id: hit memory limits; retrying with --max-jobs 1 --cores 4" >&2
    cores=4
  done
  valid_toplevel || failed 1
}

case $mode in
  prepare)
    [[ $(git_as_jesse -C "$repo" rev-parse --verify "$prepare_ref") == "$commit" ]] ||
      refuse 8 "$prepare_ref does not point at $commit"
    rm -f -- "$receipt" "$prepared_root" || failed "$?"
    consume=1
    fetch_source
    build
    # Nix 2.36 can crash scanning runtime roots during local auto-GC.
    # The build already holds this output and uses the normal GC settings.
    nix-store --option min-free 0 --realise "$toplevel" --add-root "$prepared_root" >/dev/null || failed "$?"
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
  switch)
    check_main
    check_published
    fetch_source
    build
    ;;
esac

check_published
check_main
if [[ $mode == activate ]]; then
  consume=1
fi
echo "host-switch: $id: activating $commit"
if nix-env --option min-free 0 -p /nix/var/nix/profiles/system --set "$toplevel" &&
  "$toplevel/bin/switch-to-configuration" switch; then
  status 'done' 0
else
  status failed "$?"
fi
