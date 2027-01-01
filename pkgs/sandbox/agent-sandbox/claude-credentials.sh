# shellcheck shell=bash

# Prints the credentials a sandbox should hold, or nothing when it already holds them: the host's
# login while its access token is valid, else the sandbox's own, always without a refresh token.
# A refresh token works once, so a sandbox that renewed a copy of the host's would sign the host out.
# The sandbox's own MCP logins stay, apart from refresh tokens an older sync copied from the host.
claude_sandbox_credentials() {
  jq -cn --rawfile host "$1" --rawfile sandbox "$2" '
    def object: if type == "object" then . else {} end;
    def parse: (try fromjson catch {}) | object;
    def access_only: with_entries(select(.key | test("refresh"; "i") | not));
    def usable:
      (.accessToken | type) == "string" and .accessToken != "" and
      (.expiresAt | type) == "number" and .expiresAt > now * 1000;
    ($host | parse) as $h | ($sandbox | parse) as $s |
    ($h.claudeAiOauth | object) as $login |
    ($h.mcpOAuth | object) as $host_mcp |
    (if $login | usable then $login else $s.claudeAiOauth | object end | access_only) as $given |
    $s |
    if $given == {} then del(.claudeAiOauth) else .claudeAiOauth = $given end |
    if (.mcpOAuth | type) == "object" then
      .mcpOAuth |= with_entries(
        ($host_mcp[.key] | object | .refreshToken) as $copied |
        if $copied != null and (.value | object | .refreshToken) == $copied then del(.value.refreshToken) else . end
      )
    else . end |
    select(. != $s)
  ' 2>/dev/null
}

# Claude Code's OAuth refresh locks are proper-lockfile directories: a holder touches its lock
# every 5 seconds, a lock untouched for 60 seconds is stale and may be taken over, and a holder
# whose lock was touched or replaced by anyone else counts it as lost. This run stamps the locks it
# holds with its own nonce in the mtime's nanoseconds, so a successor's lock never passes for one of
# ours, even on a reused inode. The sandbox can swap a symlink in at any moment, so no lock
# operation follows one: stamps touch only the link itself and never create, every check uses
# lstat, and a lock is removed only while it is still the directory this run made.
stamp_claude_lock() {
  touch -h -c -m -d "@$(date +%s).$2" -- "$1" 2>/dev/null
}

# Whether this run still holds a lock: the same directory with its stamp and, given a maximum
# age, touched recently enough that no one may take it over yet.
holds_claude_lock() {
  local lock=$1 inode=$2 nonce=$3 max_age=${4:-} type ino mtime
  read -r type ino mtime < <(stat -c '%F %i %.9Y' -- "$lock" 2>/dev/null) || return 1
  [[ $type == directory && $ino == "$inode" && $mtime == *".$nonce" ]] || return 1
  [[ -z $max_age ]] || (($(date +%s) - ${mtime%.*} < max_age))
}

# Restamps a lock this run holds, unless it is old enough that someone may be taking it over, and
# checks it still holds it afterwards.
restamp_claude_lock() {
  holds_claude_lock "$1" "$2" "$3" 50 && stamp_claude_lock "$1" "$3" && holds_claude_lock "$1" "$2" "$3"
}

remove_claude_lock() {
  [[ $(stat -c '%F %i' -- "$1" 2>/dev/null) == "directory $2" ]] && rmdir -- "$1" 2>/dev/null
}

# Takes a lock, or a stale one over, stamps it, and prints its inode. A stale lock is checked
# again just before it is removed, which narrows, as in proper-lockfile itself, but can't close the
# window in which another process takes the same stale lock over.
take_claude_lock() {
  local lock=$1 nonce=$2 stale mtime inode
  if ! mkdir -- "$lock" 2>/dev/null; then
    stale=$(stat -c '%F %i %.9Y' -- "$lock" 2>/dev/null) || return 1
    [[ $stale == 'directory '* ]] || return 1
    mtime=${stale##* }
    (($(date +%s) - ${mtime%.*} > 60)) || return 1
    [[ $(stat -c '%F %i %.9Y' -- "$lock" 2>/dev/null) == "$stale" ]] || return 1
    inode=${stale#directory }
    remove_claude_lock "$lock" "${inode%% *}" || return 1
    mkdir -- "$lock" 2>/dev/null || return 1
  fi
  inode=$(stat -c '%F %i' -- "$lock" 2>/dev/null) || return 1
  [[ $inode == 'directory '* ]] || return 1
  inode=${inode#directory }
  if ! stamp_claude_lock "$lock" "$nonce" || ! holds_claude_lock "$lock" "$inode" "$nonce"; then
    remove_claude_lock "$lock" "$inode" || true
    return 1
  fi
  echo "$inode"
}

claude_credentials_fingerprint() {
  stat -c '%F:%d:%i:%s:%.9Y:%.9Z' -- .credentials.json 2>/dev/null || echo missing
}

# Copies a file into private staging for parsing, without following a symlink or blocking on a
# FIFO, and only when it is a regular file of at most 64 KiB.
copy_small_file() {
  local file=$1 out=$2 size
  case $(stat -c %F -- "$file" 2>/dev/null) in
    'regular file' | 'regular empty file') ;;
    *) return 1 ;;
  esac
  dd if="$file" of="$out" iflag=nofollow,nonblock,fullblock bs=65537 count=1 status=none 2>/dev/null || return 1
  size=$(stat -c %s -- "$out") || return 1
  ((size <= 65536))
}

# Gives a sandbox home the host's Claude access token, whatever login it holds, and takes any
# refresh token away from it. The host renews the login (claude-login-renew.ts); a sandbox whose
# token expired keeps it until the host's next one arrives, and running chats read the file again.
#
# Only one snapshot of the host file is checked and installed, so a host refresh mid-sync can't
# slip in a half-written or expired file. Holding the sandbox Claude's refresh locks, kept fresh
# while held, keeps it from refreshing meanwhile; just before the swap the sync checks that it
# still holds them and that the sandbox file is unchanged, and a busy or changed sandbox waits for
# the next run. Writers that ignore these locks, such as a /login in the sandbox, aren't excluded:
# the last check only narrows their window. The snapshot is renamed in, never copied across
# filesystems, from a directory the sandbox cannot swap out from under it.
#
# Run it in its own subshell or background job: it changes directory, sets traps and exits, and
# releases its locks when it exits or is sent HUP, INT or TERM.
sync_claude_credentials() {
  local src=$1 home=$2 staging=$3
  {
    refuse() {
      echo "agent-sandbox: refusing $1" >&2
      exit 1
    }
    cd -P -- "$home" || exit 1
    root=$PWD
    if [[ -L .claude ]]; then
      refuse "symlink $home/.claude"
    elif [[ ! -e .claude ]]; then
      exit 0
    elif [[ ! -d .claude ]]; then
      refuse "non-directory $home/.claude"
    fi
    if ! cd -P -- ./.claude || [[ $PWD != "$root/.claude" ]]; then
      refuse "symlink $home/.claude"
    fi
    if [[ -L .credentials.json ]]; then
      refuse "symlink $home/.claude/.credentials.json"
    fi
    mkdir -m 700 -- "$staging" 2>/dev/null || true
    if [[ -L $staging || ! -d $staging || $(stat -c %u -- "$staging") != "$(id -u)" ]]; then
      refuse "staging directory $staging"
    fi
    chmod 700 -- "$staging" || exit 1
    # A run killed outright leaves its staging files behind.
    for file in "$staging"/credentials.* "$staging"/sandbox.*; do
      [[ -f $file && ! -L $file ]] || continue
      mtime=$(stat -c %Y -- "$file" 2>/dev/null) || continue
      if (($(date +%s) - mtime > 600)); then
        rm -f -- "$file"
      fi
    done
    snapshot='' seen='' given='' locks=() inodes=() heartbeat=''
    nonce=$(printf '%09d' $(((RANDOM << 15 | RANDOM) % 1000000000)))
    # shellcheck disable=SC2329
    release() {
      trap '' HUP INT TERM
      if [[ -n $heartbeat ]]; then
        kill "$heartbeat" 2>/dev/null || true
        wait "$heartbeat" 2>/dev/null || true
      fi
      for i in "${!locks[@]}"; do
        if holds_claude_lock "${locks[i]}" "${inodes[i]}" "$nonce"; then
          remove_claude_lock "${locks[i]}" "${inodes[i]}" || true
        fi
      done
      rm -f -- ${snapshot:+"$snapshot"} ${seen:+"$seen"} ${given:+"$given"}
    }
    trap release EXIT
    trap 'exit 1' HUP INT TERM
    snapshot=$(mktemp -p "$staging" credentials.XXXXXXXX) || exit 1
    seen=$(mktemp -p "$staging" sandbox.XXXXXXXX) || exit 1
    given=$(mktemp -p "$staging" credentials.XXXXXXXX) || exit 1
    if [[ -e $src ]] && ! copy_small_file "$src" "$snapshot"; then
      echo "agent-sandbox: skipping the host's Claude login: not a regular file of at most 64 KiB" >&2
      exit 0
    fi
    # A signal while a lock is taken waits until it is recorded for release.
    for lock in .oauth_refresh.lock "$root/.claude.lock"; do
      stop=''
      trap 'stop=1' HUP INT TERM
      if ! inode=$(
        trap '' HUP INT TERM
        take_claude_lock "$lock" "$nonce"
      ); then
        trap 'exit 1' HUP INT TERM
        [[ -z $stop ]] || exit 1
        exit 0
      fi
      locks+=("$lock")
      inodes+=("$inode")
      trap 'exit 1' HUP INT TERM
      [[ -z $stop ]] || exit 1
    done
    # Stops with this run, even one killed outright, and never touches a lock it no longer holds
    # or one old enough for someone else to be taking over.
    owner=$BASHPID
    (
      # A signal that lands before the sleep's PID is known still stops the sleep just after.
      stop='' sleeper=''
      trap 'stop=1; kill ${sleeper:+"$sleeper"} 2>/dev/null || true' HUP INT TERM
      while [[ -z $stop ]] && kill -0 "$owner" 2>/dev/null; do
        sleep 5 &
        sleeper=$!
        if [[ -n $stop ]]; then
          kill "$sleeper" 2>/dev/null || true
          break
        fi
        wait "$sleeper" || true
        sleeper=''
        if [[ -n $stop ]] || ! kill -0 "$owner" 2>/dev/null; then
          break
        fi
        for i in "${!locks[@]}"; do
          restamp_claude_lock "${locks[i]}" "${inodes[i]}" "$nonce" || true
        done
      done
    ) </dev/null >/dev/null 2>&1 &
    heartbeat=$!
    before=$(claude_credentials_fingerprint)
    if [[ $before != missing ]]; then
      if ! copy_small_file .credentials.json "$seen"; then
        refuse "$home/.claude/.credentials.json: not a regular file of at most 64 KiB"
      fi
    fi
    claude_sandbox_credentials "$snapshot" "$seen" >"$given" || exit 1
    [[ -s $given ]] || exit 0
    [[ $(claude_credentials_fingerprint) == "$before" ]] || exit 0
    for i in "${!locks[@]}"; do
      holds_claude_lock "${locks[i]}" "${inodes[i]}" "$nonce" 50 || exit 0
    done
    mv --no-copy -fT -- "$given" .credentials.json || exit 1
    exit 0
  }
}
