#!/usr/bin/env bash

# shellcheck source=/dev/null
source "$AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB"

data=${XDG_DATA_HOME:-$HOME/.local/share}/agent-sandbox
private_credentials_dir() {
  mkdir -m 700 -- "$1" 2>/dev/null || true
  if [[ -L $1 || ! -d $1 || $(stat -c %u -- "$1") != "$(id -u)" ]]; then
    echo "agent-sandbox: refusing staging directory $1" >&2
    return 1
  fi
  chmod 700 -- "$1"
}

sync_colab_credentials() (
  mkdir -p -- "$data"
  private_credentials_dir "$data/credential-staging"
  private_credentials_dir "$data/colab"
  given=$(mktemp -p "$data/credential-staging" credentials.XXXXXXXX)
  trap 'rm -f -- "$given"' EXIT
  if timeout -k 1 5 "$AGENT_SANDBOX_COLAB_TOKEN" "$given" 2>/dev/null; then
    mv --no-copy -fT -- "$given" "$data/colab/token.json"
  elif [[ $? == 3 ]]; then
    # Only a successful search of the unlocked collection can establish logout.
    rm -f -- "$data/colab/token.json"
  else
    echo "agent-sandbox: Colab login unavailable or keyring locked, skipping sync" >&2
  fi
)

if [[ -n ${AGENT_SANDBOX_COLAB_TOKEN:-} ]]; then
  sync_colab_credentials
fi

homes=("$@")
if [[ ${#homes[@]} == 0 ]]; then
  homes=("$data/home" "$data"/steam-workspaces/*/home "$data"/tmp/*/home)
fi
# Each sandbox syncs in a child that releases its locks on a signal, so stop it and wait for it
# rather than leaving it behind.
child='' stopping=''
# shellcheck disable=SC2329
forward() {
  stopping=1
  if [[ -n $child ]]; then
    kill -s TERM "$child" 2>/dev/null || true
  fi
}
trap forward HUP INT TERM

status=0
for home in "${homes[@]}"; do
  [[ -z $stopping ]] || break
  [[ -d $home && ! -L $home ]] || continue
  sync_claude_credentials "$HOME/.claude/.credentials.json" "$home" "$data/credential-staging" &
  child=$!
  if [[ -n $stopping ]]; then
    forward
  fi
  # A wait cut short by a forwarded signal returns while the child is still running.
  until wait "$child"; do
    if ! kill -0 "$child" 2>/dev/null; then
      status=1
      break
    fi
  done
  child=''
done
[[ -z $stopping ]] || exit 1
exit "$status"
