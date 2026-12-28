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
# Fetching a private flake input needs the key in Jesse's session agent. Real Nix checks the hash
# of every Git object it reads. iets doesn't, and sandboxes can replace objects in the repository.
nix_as_jesse() {
  local uid
  uid=$(id -u jesse) || return
  as_jesse env SSH_AUTH_SOCK="/run/user/$uid/ssh-agent" GIT_SSH_COMMAND='ssh -o BatchMode=yes' \
    IETS_NIX_FALLBACK=always "$@"
}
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
  local source="git+file://$repo?ref=$1&rev=$commit"
  local target="$source#nixosConfigurations.$host.config.system.build.toplevel"
  # These paths and the processor count come from the service environment, never the inbox.
  # shellcheck disable=SC2034
  local meminfo=${HOST_SWITCH_MEMINFO:-/proc/meminfo}
  # shellcheck disable=SC2034
  local cgroup_root=${HOST_SWITCH_CGROUP_ROOT:-/sys/fs/cgroup}
  local threads=${HOST_SWITCH_NPROC:-$(nproc)}
  local before rc started=$SECONDS remaining=$build_timeout toplevel_drv check_drv
  echo "host-switch: $id: building $commit"
  if [[ $mode == prepare ]]; then
    # Force the existing host-check platform assertion and verify that checks.<system>.host-<host>
    # evaluates to the same derivation as the configured toplevel.
    toplevel_drv=$(nix_as_jesse timeout -k 5 "$remaining" nix eval --raw --pure-eval --no-accept-flake-config \
      --no-update-lock-file "$target.drvPath") || failed "$?"
    remaining=$((build_timeout - (SECONDS - started)))
    ((remaining > 0)) || failed 124
    check_drv=$(nix_as_jesse timeout -k 5 "$remaining" nix eval --raw --pure-eval --no-accept-flake-config \
      --no-update-lock-file "$source#checks.$system.host-$host.drvPath") || failed "$?"
    if [[ -z $toplevel_drv || $toplevel_drv != "$check_drv" ]]; then
      echo "host-switch: $id: checks.$system.host-$host ($check_drv) does not match toplevel ($toplevel_drv)" >&2
      failed 1
    fi
    remaining=$((build_timeout - (SECONDS - started)))
    ((remaining > 0)) || failed 124
  fi
  build_dir=$(mktemp -d -- "$dir/.build.XXXXXXXX") || failed "$?"
  chown jesse -- "$build_dir" || failed "$?"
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
      --pure-eval --no-accept-flake-config --no-update-lock-file --print-out-paths \
      --out-link "$build_dir/system" "$target" 2>"$errors"); then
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
    build "$prepare_ref"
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
if nix-env --option min-free 0 -p /nix/var/nix/profiles/system --set "$toplevel" &&
  "$toplevel/bin/switch-to-configuration" switch; then
  status 'done' 0
else
  status failed "$?"
fi
