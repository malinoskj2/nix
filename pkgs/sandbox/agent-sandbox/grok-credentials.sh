# shellcheck shell=bash

# Gives a sandbox home the host's Grok login without its refresh token, which may work only once: a
# sandbox that used it would sign the host out. An expired or missing host login leaves the
# sandbox's own alone, and an API key is never passed on.
#
# The sandbox can change its home at any moment, so the login is staged outside it and renamed over
# whatever stands at its path, which no link there can redirect. Run it in its own subshell: it
# changes directory and exits. It needs copy_small_file from claude-credentials.sh.
sync_grok_login() {
  local src=$1 home=$2 staging=$3 root given
  refuse() {
    echo "agent-sandbox: not giving $home Grok's login: $1" >&2
    exit 1
  }
  [[ -e $src ]] || exit 0
  cd -P -- "$home" || exit 1
  root=$PWD
  [[ -e .grok || -L .grok ]] || exit 0
  [[ -d .grok && ! -L .grok ]] || refuse '.grok is not a plain folder'
  if ! cd -P -- ./.grok || [[ $PWD != "$root/.grok" ]]; then
    refuse '.grok is not a plain folder'
  fi
  mkdir -m 700 -- "$staging" 2>/dev/null || true
  if [[ -L $staging || ! -d $staging || $(stat -c %u -- "$staging") != "$(id -u)" ]]; then
    refuse "$staging is not a private folder"
  fi
  given=$(mktemp -d -p "$staging" grok.XXXXXXXX) || exit 1
  # shellcheck disable=SC2064
  trap "rm -rf -- '$given'" EXIT
  trap 'exit 1' HUP INT TERM
  copy_small_file "$src" "$given/host" || refuse "the host's is not a regular file of at most 64 KiB"
  (umask 077 && grok_access_only "$given/host" >"$given/auth.json") || refuse "the host's is not readable JSON"
  [[ -s $given/auth.json ]] || exit 0
  if copy_small_file auth.json "$given/sandbox" && cmp -s "$given/auth.json" "$given/sandbox"; then
    exit 0
  fi
  mv --no-copy -fT -- "$given/auth.json" auth.json || refuse 'could not replace auth.json'
}

# Grok writes expiry times with nanoseconds, which jq's date parser doesn't take.
grok_access_only() {
  jq '
    def live:
      .expires_at == null or
      ((.expires_at | sub("\\.[0-9]+"; "") | try fromdateiso8601 catch 0) > now);
    with_entries(select(
      .value | type == "object" and (.key | type == "string" and . != "") and (.oidc_issuer | type == "string") and live
    ) | .value |= with_entries(select(.key | test("refresh"; "i") | not))) |
    select(. != {})
  ' "$1" 2>/dev/null
}
