# shellcheck shell=bash
# Invoked by host-switch.service. Only inbox/ is writable by Jesse.
set -euo pipefail

dir=$1
repo=$2
origin=$3
host=$4
repo_guard=$5
build_timeout=$6

as_jesse() { runuser -u jesse -- env HOME=/home/jesse GIT_TERMINAL_PROMPT=0 "$@"; }
git_as_jesse() { as_jesse timeout -k 5 60 git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }

# Claim the request with a rename before reading it. Run every operation on
# inbox paths as Jesse, including the bounded read if someone swaps in a FIFO.
# shellcheck disable=SC2016
if ! request=$(as_jesse timeout -k 1 5 bash -euc '
  claimed=$(mktemp -d -- "$1/.claimed.XXXXXXXX")
  trap '\''rm -rf -- "$claimed"'\'' EXIT
  mv -T -- "$1/request" "$claimed/request"
  [[ -f "$claimed/request" && ! -L "$claimed/request" ]]
  head -c 79 -- "$claimed/request"
' bash "$dir/inbox"); then
  echo 'host-switch: cannot read a regular request file' >&2
  exit 0
fi

id=${request%% *}
if [[ ! "$id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then
  echo 'host-switch: malformed request ID' >&2
  exit 0
fi
commit=${request#"$id "}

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

if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  commit=invalid
  refuse 2 'the request was not a commit'
fi
as_jesse timeout -k 5 60 "$repo_guard" "$repo" ||
  refuse 4 "could not verify $repo's Git config and hooks"
main=$(git_as_jesse -C "$repo" rev-parse refs/heads/main) ||
  refuse 3 "cannot resolve the head of main in $repo"
[[ "$commit" == "$main" ]] || refuse 3 "$commit is not the head of main ($main)"
# Check the fixed URL without Jesse's Git config, which could rewrite its destination.
published=$(cd / && GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
  timeout -k 5 60 git ls-remote "$origin" refs/heads/main) ||
  refuse 5 "cannot read main from $origin"
published=${published%%[[:space:]]*}
[[ "$published" == "$commit" ]] || refuse 6 "$commit is not main on $origin ($published); push it first"

echo "host-switch: $id: building $commit"
if toplevel=$(as_jesse timeout -k 5 "$build_timeout" nix build --no-link --print-out-paths \
  "git+file://$repo?ref=main&rev=$commit#nixosConfigurations.$host.config.system.build.toplevel"); then
  echo "host-switch: $id: activating $commit"
else
  status failed "$?"
  exit 0
fi
if nix-env -p /nix/var/nix/profiles/system --set "$toplevel" &&
  "$toplevel/bin/switch-to-configuration" switch; then
  status 'done' 0
else
  status failed "$?"
fi
