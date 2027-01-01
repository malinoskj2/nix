#!/usr/bin/env bash

# Logins, arXiv watches, Steam (its client, logins, Proton prefixes and saves), sccache, the
# Unreal, s&box and NVIDIA shader caches and the package managers' download caches survive;
# everything else in the shared sandbox home goes, unpacked sources and
# downloaded executables included.
keep=(
  .claude.json
  .claude/.credentials.json
  .codex/auth.json
  .gemini/oauth_creds.json
  .gemini/antigravity-cli/antigravity-oauth-token
  .local/share/opencode/auth.json
  .local/share/arxiv-mcp-server/papers/watched_topics.json
  .zcode/cli/config.json
  .ssh
  .orca-relay
  .steam
  .steampath
  .local/share/Steam
  .cache/sccache
  .cache/unreal-engine
  .cache/sbox
  .cache/nvidia
  .cargo/registry/cache
  .cargo/git/db
  .npm/_cacache
  .cache/pnpm
)
# Download caches and their unit of eviction: a file, or a whole Git database.
retained=(
  .cargo/registry/cache:file
  .cargo/git/db:dir
  .npm/_cacache:file
  .cache/pnpm:file
)
cache_max_age_days=30
cache_max_bytes=$((10 << 30))

usage() {
  echo 'usage: agent-sandbox-clean [--if-older-than DAYS]' >&2
  exit 2
}

min_age_days=
case ${1:-} in
  '') ;;
  --if-older-than)
    [[ ${2:-} =~ ^[0-9]+$ ]] || usage
    min_age_days=$2
    ;;
  *) usage ;;
esac

data=${XDG_DATA_HOME:-$HOME/.local/share}/agent-sandbox
home=$data/home
stamp=$data/last-clean

if [[ -n $min_age_days && -e $stamp ]] &&
  [[ -z $(find "$stamp" -maxdepth 0 -mtime "+$((min_age_days - 1))") ]]; then
  exit 0
fi

running=$(docker ps --format '{{.Names}}' --filter name=^agent-sandbox-)
if [[ -n $(grep -vx agent-sandbox-codex-server <<<"$running" || true) ]]; then
  echo 'agent-sandbox-clean: sandboxes are running; stop them with agent-sandbox-kill first' >&2
  exit 75
fi
# The shared Codex server works out of the home; the next launch starts it again.
systemctl --user stop agent-sandbox-codex-server.service

uid=$(id -u)
remove_discarded() {
  local entry=$1
  if [[ ! -w ${entry%/*} ]]; then
    chmod u+w -- "${entry%/*}" 2>/dev/null || true
  fi
  if [[ -d $entry && ! -L $entry ]]; then
    # Orca uploads read-only directories. Docker also left root-owned mount
    # points that we cannot chmod but can unlink from a writable parent.
    find "$entry" -type d \( ! -uid "$uid" -prune -o ! -perm -u=w -exec chmod u+w -- {} + \)
  fi
  if ! rm -rf -- "$entry"; then
    if [[ -z $(find "$entry" -uid 0 -print -quit 2>/dev/null) ]]; then
      return 1
    fi
    printf 'agent-sandbox-clean: root-owned leftovers remain under %s\n' "$entry" >&2
  fi
}

# Remove everything under $1 except kept paths, descending only into
# directories that contain one.
prune() {
  local dir=$1 rel=$2 entry name path k kept descend
  for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [[ -e $entry || -L $entry ]] || continue
    name=${entry##*/}
    path=${rel:+$rel/}$name
    kept='' descend=''
    for k in "${keep[@]}"; do
      if [[ $k == "$path" ]]; then
        kept=1
        break
      elif [[ $k == "$path"/* ]]; then
        descend=1
      fi
    done
    if [[ -n $kept && ! -L $entry ]]; then
      continue
    elif [[ -n $descend && -d $entry && ! -L $entry ]]; then
      prune "$entry" "$path"
    else
      remove_discarded "$entry"
    fi
  done
}

# Lists a cache's entries as "mtime bytes path", NUL-separated. A Git database
# is as old as its newest file.
cache_entries() {
  local dir=$1 unit=$2 entry newest
  if [[ $unit == file ]]; then
    find "$dir" -type f -printf '%T@ %s %p\0'
    return
  fi
  for entry in "$dir"/*/; do
    entry=${entry%/}
    [[ -d $entry && ! -L $entry ]] || continue
    newest=$(find "$entry" -type f -printf '%T@\n' | sort -n | tail -n 1)
    printf '%s %s %s\0' "${newest:-0}" "$(du -sb -- "$entry" | cut -f1)" "$entry"
  done
}

# Drops entries older than the age limit, then the oldest until the cache fits.
trim_cache() {
  local dir=$home/$1 unit=$2 cutoff total=0 record stamp size path
  [[ -d $dir && ! -L $dir ]] || return 0
  cutoff=$(($(date +%s) - cache_max_age_days * 86400))
  local -a records=()
  mapfile -d '' -t records < <(cache_entries "$dir" "$unit" | sort -z -n)
  for record in "${records[@]}"; do
    size=${record#* }
    total=$((total + ${size%% *}))
  done
  for record in "${records[@]}"; do
    stamp=${record%% *}
    size=${record#* }
    path=${size#* }
    size=${size%% *}
    if ((${stamp%.*} >= cutoff && total <= cache_max_bytes)); then
      break
    fi
    remove_discarded "$path"
    total=$((total - size))
  done
  find "$dir" -mindepth 1 -depth -type d -empty -delete
}

if [[ -L $home ]]; then
  echo "agent-sandbox-clean: refusing symlinked sandbox home $home" >&2
  exit 1
fi
before=$(du -sb "$home" 2>/dev/null | cut -f1 || true)
if [[ -d $home ]]; then
  prune "$home" ''
  pnpm=$home/.cache/pnpm
  if [[ ! -L $home/.cache && ! -L $pnpm && -d $pnpm ]]; then
    # dlx installs packages directly under pnpm or one version directory down.
    if [[ -L $pnpm/dlx || -e $pnpm/dlx ]]; then
      remove_discarded "$pnpm/dlx"
    fi
    for version in "$pnpm"/*; do
      [[ ! -L $version && -d $version ]] || continue
      if [[ -L $version/dlx || -e $version/dlx ]]; then
        remove_discarded "$version/dlx"
      fi
    done
  fi
  for cache in "${retained[@]}"; do
    trim_cache "${cache%:*}" "${cache##*:}"
  done
fi
for entry in "$data"/tmp/*; do
  remove_discarded "$entry"
done
after=$(du -sb "$home" 2>/dev/null | cut -f1 || true)
mkdir -p "$data"
touch "$stamp"
echo "agent-sandbox-clean: freed $(numfmt --to=iec $((${before:-0} - ${after:-0}))), $(numfmt --to=iec "${after:-0}") kept"
