#!/usr/bin/env bash

uid=$(id -u)
# The host's nix-daemon trusts root, and the container would share the daemon socket.
if [[ $uid == 0 ]]; then
  echo "agent-sandbox: refusing to run as root" >&2
  exit 2
fi
gid=$(id -g)
user=$(id -un)
group=$(id -gn)
runtime=/run/user/$uid

# The work variant (the work Mac's VM) has no GPU, Steam, Unreal or local models, and runs only
# Claude and Codex.
work=
if [[ ${AGENT_SANDBOX_VARIANT:-home} == work ]]; then
  work=1
fi

# --display brings up the headless displays at startup; without it, agents start them with
# sandbox-display. Every sandbox but the work variant's runs Steam, so seccomp and /proc are loosened
# for Steam's and Proton's bubblewrap. Without an agent flag, the arguments are the container's
# command, Claude by default.
display=
steam=1
if [[ -n $work ]]; then
  steam=
fi
steam_workspace_arg=
participation=
agent=
while [[ $# -gt 0 ]]; do
  case $1 in
    --display)
      display=1
      shift
      ;;
    --steam-workspace)
      steam_workspace_arg=${2:?missing Steam workspace path}
      shift 2
      ;;
    --participation)
      participation=1
      shift
      ;;
    --claude | --codex | --antigravity | --opencode | --grok)
      agent=${1#--}
      if [[ -n $work && $agent != claude && $agent != codex ]]; then
        echo "agent-sandbox: this host's sandbox runs only Claude and Codex" >&2
        exit 2
      fi
      shift
      break
      ;;
    *) break ;;
  esac
done
if [[ -n $work && -n $steam_workspace_arg ]]; then
  echo "agent-sandbox: this host's sandbox has no Steam support" >&2
  exit 2
fi
if [[ -n $participation ]]; then
  if [[ $agent != claude && $agent != codex && $agent != antigravity ]]; then
    echo "agent-sandbox: --participation supports only claude, codex and antigravity" >&2
    exit 2
  fi
  if [[ -n $display || -n $steam_workspace_arg ]]; then
    echo "agent-sandbox: --participation does not support displays or Steam workspaces" >&2
    exit 2
  fi
  steam=
fi

data=${XDG_DATA_HOME:-$HOME/.local/share}/agent-sandbox
sandbox_home=$data/home
steam_state_root=$data/steam-workspaces
# The workspaces listed in steam-worktrees keep the private home and tools they had when Steam was
# opt-in, with their Steam logins, prefixes and agent sessions. Every other sandbox runs Steam from
# the shared home, with tool copies of its own.
steam_workspace=
if [[ -n $steam ]]; then
  # shellcheck source=/dev/null
  source "$AGENT_SANDBOX_STEAM_WORKSPACE_LIB"
  cd -P . || exit 2
  if [[ -n $steam_workspace_arg ]]; then
    if ! steam_workspace=$(approved_steam_workspace) || [[ $steam_workspace != "$steam_workspace_arg" ]]; then
      echo 'agent-sandbox: the physical launch directory is outside the approved Steam workspace' >&2
      exit 2
    fi
  fi
  if [[ -n $steam_workspace ]]; then
    steam_state=$(steam_state_dir "$steam_workspace")
    sandbox_home=$steam_state/home
  else
    steam_state=$steam_state_root/shared
  fi
  steam_tools=$steam_state/tools
fi
model_root=$HOME/.local/share/models
if [[ -s $HOME/.config/local-models/root ]]; then
  model_root=$(<"$HOME/.config/local-models/root")
fi
model_stores=()
if [[ -s $HOME/.config/local-models/stores ]]; then
  mapfile -t model_stores <"$HOME/.config/local-models/stores"
fi
mounted_model_stores=()
if [[ -s $HOME/.config/local-models/mounted-stores ]]; then
  mapfile -t mounted_model_stores <"$HOME/.config/local-models/mounted-stores"
fi
tiered_models=0
if [[ -s $HOME/.config/local-models/tiered ]]; then
  tiered_models=1
fi
steam_common=$HOME/.local/share/Steam/steamapps/common
steam_workshop=$HOME/.local/share/Steam/steamapps/workshop
shared=(
  "$HOME/projects"
  "$HOME/projects-archive"
  "$HOME/Downloads"
  "$HOME/orca/workspaces"
  "$HOME/.orca/bots"
)
if [[ -z $work ]]; then
  shared+=(
    "$HOME/.cache/img2char3d"
    "$HOME/.local/share/unreal-engine"
  )
fi
# Only Tohru merges to main and switches hosts. She and Chad run on the host, and their homes
# hold their instructions and memory.
nix_repo=$HOME/nix
protected_homes=("$HOME/.orca/bots/tohru" "$HOME/.orca/bots/chad")
media=/tmp/agent-media
media_share=/mnt/media3/agent-sandbox
asset_archive=/mnt/media3/agent
orca_relay_dir=$runtime/agent-sandbox-orca
# Never under the shared hook directory above: a sandbox reaches only its own relay.
orca_relays=$runtime/agent-sandbox-orca-relay
orca_data=${ORCA_USER_DATA_PATH:-$HOME/.config/orca}
if [[ $orca_data != /* || $orca_data == *:* ]]; then
  echo 'agent-sandbox: invalid ORCA_USER_DATA_PATH' >&2
  exit 2
fi
codex_socket_dir=$runtime/agent-sandbox-codex
model_stage_dir=$runtime/local-models
basalt_bridge_dir=$runtime/basalt-a3b-bridge
dory_bridge_dir=$runtime/dory2
# The folder above it holds the host's own socket, which tells and allows more.
memory_service_dir=$runtime/agent-memory/sandbox
gallery_registry=$HOME/.local/state/media-gallery
gflow_home=$HOME/.local/share/gflow-cli
dev_bin=${DEV_BIN:-$HOME/.local/dev-bin}
# On disk: tmpfs is charged to the slice as shmem, which no OOM kill frees.
tmp_root=$data/tmp
container_tmp=$tmp_root/$$
ssh_dir=$data/ssh
image_ref="agent-sandbox:${AGENT_SANDBOX_TAG#hash-}"

workdir=$HOME/projects
for dir in "${shared[@]}" "$nix_repo"; do
  if [[ $PWD == "$dir" || $PWD == "$dir"/* ]]; then
    workdir=$PWD
  fi
done

# Keep bind mounts in order: writable child mounts override read-only parents.
mounts=()

prepare_mount_point() {
  node -- "$AGENT_SANDBOX_MOUNT_POINT" "$@"
}

# Prepare nested targets on the host-backed home and /tmp before Docker can
# create them and their parents as root.
sandbox_mount_point() {
  local src=$1 dst=${2:-$1} root rel
  case $dst in
    "$HOME"/*) root=$sandbox_home rel=${dst#"$HOME"/} ;;
    /tmp/*) root=$container_tmp rel=${dst#/tmp/} ;;
    *) return 0 ;;
  esac
  if [[ -d $src ]]; then
    prepare_mount_point "$root" dir "$rel"
  elif [[ -f $src ]]; then
    prepare_mount_point "$root" file "$rel"
  fi
}

mount_readonly() {
  local src=$1 dst=${2:-$1}
  [[ -d $src || -f $src ]] || return 0
  sandbox_mount_point "$src" "$dst"
  mounts+=(--volume "$src:$dst:ro")
}

# A path with no symlink in it, so neither Docker nor the container can be pointed elsewhere.
plain_dir() {
  [[ -d $1 && $(realpath -e -- "$1") == "$1" ]]
}

# Whether a path is, or is inside, a directory sandboxes may only read.
protected_path() {
  local path dir
  path=$(realpath -m -- "$1")
  for dir in "$nix_repo" "${protected_homes[@]}"; do
    dir=$(realpath -m -- "$dir")
    if [[ $path == "$dir" || $path == "$dir"/* ]]; then
      return 0
    fi
  done
  return 1
}

protected_mount() {
  local path state
  path=$(realpath -m -- "$1")
  state=$(realpath -m -- "$steam_state_root")
  protected_path "$path" ||
    [[ $path == / || $path == "$state" || $path == "$state"/* || $state == "$path"/* ]]
}

# ~/nix is read-only. A sandbox still commits, branches, rebases and fetches in its own worktree,
# whose admin directory, objects, reflogs, remote-tracking refs and prefixed branches, such as
# malinoskj2/<worktree>, live in ~/nix/.git. The main checkout, .git/config, hooks, info, HEAD,
# packed-refs and every top-level branch, main among them, stay read-only. A sandbox can move
# another worker's prefixed branch, so nix-land lands only the reviewed commit it is given. Git
# replaces a file by renaming its lock over it, and a host-side rename detaches a file bind in
# every other mount namespace, so each writable part is a directory.
nix_repo_mounts() {
  local git=$nix_repo/.git dir prefix own_prefix
  args+=(--volume "$nix_repo:$nix_repo:ro")
  plain_dir "$git/refs/heads" || return 0
  if ! plain_dir "$AGENT_SANDBOX_EMPTY_DIR" || [[ -n $(find "$AGENT_SANDBOX_EMPTY_DIR" -mindepth 1 -print -quit) ]]; then
    echo "agent-sandbox: refusing to start: $AGENT_SANDBOX_EMPTY_DIR is not an empty plain directory" >&2
    exit 2
  fi
  # Branches under a prefix that only packed-refs holds have no directory to mount yet.
  while read -r prefix; do
    if [[ $prefix =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && ! -e $git/refs/heads/$prefix ]]; then
      mkdir "$git/refs/heads/$prefix"
    fi
  done < <(sed -nE 's|^[0-9a-f]{40} refs/heads/([^/]+)/.*|\1|p' "$git/packed-refs" 2>/dev/null | sort -u)
  own_prefix=$(own_branch_prefix "$git")
  for dir in "$git/objects" "$git/logs" "$git/worktrees" "$git/refs/remotes" "$git/refs/tags" "$git"/refs/heads/*/; do
    dir=${dir%/}
    plain_dir "$dir" || continue
    if [[ $dir == "$git"/refs/heads/* ]]; then
      branch_prefix_mount "$dir" "$own_prefix"
    else
      args+=(--volume "$dir:$dir")
    fi
  done
}

# The prefix of the branch the nix worktree containing $workdir has checked out, read as data from
# its .git file and HEAD; nothing when that isn't known.
own_branch_prefix() {
  local git=$1 dir=$workdir pointer head
  while [[ $dir == "$HOME"/?* ]]; do
    if [[ -e $dir/.git || -L $dir/.git ]]; then
      [[ -f $dir/.git && ! -L $dir/.git ]] || return 0
      IFS= read -r pointer <"$dir/.git" || return 0
      [[ $pointer == "gitdir: $git/worktrees/"* ]] || return 0
      head=${pointer#gitdir: }/HEAD
      [[ -f $head && ! -L $head ]] || return 0
      IFS= read -r head <"$head" || return 0
      if [[ $head =~ ^ref:\ refs/heads/([^/]+)/ ]]; then
        printf '%s\n' "${BASH_REMATCH[1]}"
      fi
      return 0
    fi
    dir=${dir%/*}
  done
}

# Host git reads through a symlinked ref and writes through a symbolic one, so a sandbox could
# plant either to aim a host-side update elsewhere. Such a prefix stays read-only rather than
# stopping every sandbox's launch.
branch_prefix_mount() {
  local dir=$1 own_prefix=$2 keep=$1/.sandbox-mount odd
  # pack-refs removes a prefix directory once it packs its last loose ref, leaving running
  # sandboxes on a deleted inode. Git never names or removes a dot directory, and the read-only
  # mount keeps sandboxes from removing it. A sandbox that started without that mount can still
  # swap the anchor for a symlink after this check, and a bind follows a symlinked source, so the
  # source is a fixed empty store directory and the anchor is only the mount point.
  [[ -e $keep || -L $keep ]] || mkdir "$keep"
  if ! plain_dir "$keep"; then
    if [[ -n $own_prefix && ${dir##*/} == "$own_prefix" ]]; then
      echo "agent-sandbox: refusing to start: $keep is not a plain directory; remove it on the host" >&2
      exit 2
    fi
    echo "agent-sandbox: not mounting $dir writable: $keep is not a plain directory; remove it on the host" >&2
    return 0
  fi
  odd=$(find "$dir" -mindepth 1 ! -type f ! -type d -print -quit)
  [[ -n $odd ]] || odd=$(grep -rlm1 -- '^ref:' "$dir" || true)
  if [[ -n $odd ]]; then
    echo "agent-sandbox: not mounting $dir writable: ${odd%%$'\n'*} is not a plain ref; remove it on the host" >&2
    return 0
  fi
  args+=(--volume "$dir:$dir" --volume "$AGENT_SANDBOX_EMPTY_DIR:$keep:ro")
}

copy_if_newer() {
  local src=$1 dst=$2
  if [[ -L $dst ]]; then
    echo "agent-sandbox: refusing symlink $dst" >&2
    return 1
  fi
  if [[ -f $src && (! -f $dst || $src -nt $dst) ]]; then
    cp --remove-destination "$src" "$dst"
  fi
}

seed_if_empty() {
  local src=$1 dst=$2
  if [[ -L $dst ]]; then
    echo "agent-sandbox: refusing symlink $dst" >&2
    return 1
  fi
  if [[ -f $src && ! -s $dst ]]; then
    cp --remove-destination "$src" "$dst"
    chmod u+w "$dst"
  fi
}

# A sandbox's own copy of a host project starts from the host's memory files. It is staged and
# moved into place whole under a lock, so no launch mounts a half-seeded copy.
seed_claude_project() (
  # Called as a condition, so errexit is off here.
  local project=$1 own=$2 stage dirs
  mkdir -p "${own%/*}" && exec 9<"${own%/*}" && flock 9 || exit
  if [[ -e $own || -L $own ]]; then
    plain_dir "$own" && return 0
    echo "agent-sandbox: refusing to start: $own is not a plain directory" >&2
    exit 2
  fi
  stage=$(mktemp -d "$own.XXXXXXXX") || exit
  trap 'rm -rf -- "$stage"' EXIT
  chmod 755 "$stage" || exit
  if plain_dir "$project/memory"; then
    # find refuses -execdir while PATH has a relative entry.
    local dir path=
    IFS=: read -ra dirs <<<"$PATH"
    for dir in "${dirs[@]}"; do
      [[ $dir == /* ]] && path+=${path:+:}$dir
    done
    mkdir "$stage/memory" &&
      PATH=$path find "$project/memory" -maxdepth 1 -type f -name '*.md' -execdir cp -P -t "$stage/memory" {} + || exit
  fi
  mv -T -- "$stage" "$own"
)

configure_claude() {
  # Its service does the same for running sandboxes.
  if ! timeout --kill-after=5 30 "$AGENT_SANDBOX_SYNC_CREDENTIALS" "$sandbox_home" 8>&-; then
    echo "agent-sandbox: could not check the sandbox's Claude login" >&2
    exit 1
  fi
  # Writable so /effort can save; Home Manager re-merges it on each switch.
  seed_if_empty "$HOME/.claude/settings.json" "$sandbox_home/.claude/settings.json"

  local name
  for name in CLAUDE.md skills hooks agents commands output-styles plugins rules; do
    mount_readonly "$HOME/.claude/$name"
  done

  for name in tasks tasks-archive projects; do
    mkdir -p "$HOME/.claude/$name"
    sandbox_mount_point "$HOME/.claude/$name"
    mounts+=(--volume "$HOME/.claude/$name:$HOME/.claude/$name")
  done
  # Host Claude loads the auto-memory and resumes the transcripts kept here for Tohru and Chad,
  # and for the human's sessions in ~ and the nix repository, which sandboxes can't write
  # either. Sandbox sessions there get a copy of their own instead.
  local home project own
  for home in "${protected_homes[@]}" "$HOME" "$nix_repo"; do
    project=$HOME/.claude/projects/${home//[^a-zA-Z0-9]/-}
    if [[ -e $project || -L $project ]] && ! plain_dir "$project"; then
      echo "agent-sandbox: refusing to start: $project is not a plain directory" >&2
      exit 2
    fi
    mkdir -p "$project"
    if [[ $home == "$HOME" || $home == "$nix_repo" ]]; then
      own=$data/claude-projects/${project##*/}
      seed_claude_project "$project" "$own" || exit 2
      mounts+=(--volume "$own:$project")
    else
      mounts+=(--volume "$project:$project:ro")
    fi
  done

  if [[ -d $HOME/.claude/plugins/data ]]; then
    mkdir -p "$data/plugin-data"
    mounts+=(--volume "$data/plugin-data:$HOME/.claude/plugins/data")
  fi
}

configure_codex() {
  # Every sandbox can run Codex, including Orca's SSH hosts. Authentication
  # follows the newer copy; writable config is seeded once, including empty
  # placeholders left by older launches.
  copy_if_newer "$HOME/.codex/auth.json" "$sandbox_home/.codex/auth.json"
  (
    cd "$sandbox_home/.codex" || exit
    exec 9<.
    flock 9
    seed_if_empty "$HOME/.codex/config.toml" config.toml
    # The host's loopback Discord service is unreachable here. Clean up both
    # new copies and the writable config retained by existing sandboxes.
    if [[ -f config.toml ]] && grep -Fq 'http://127.0.0.1:7781/mcp' config.toml; then
      CODEX_HOME=$PWD "$AGENT_SANDBOX_CODEX" mcp remove discord-context >/dev/null
    fi
  )

  local agents=$HOME/.codex/AGENTS.md
  local agents_source=$agents
  if [[ -f $AGENT_SANDBOX_INSTRUCTIONS && -s $AGENT_SANDBOX_INSTRUCTIONS ]]; then
    if [[ -f $agents ]]; then
      agents_source=$orca_relay/codex-AGENTS.md
      {
        cat "$agents"
        printf '\n'
        cat "$AGENT_SANDBOX_INSTRUCTIONS"
      } >"$agents_source"
    else
      agents_source=$AGENT_SANDBOX_INSTRUCTIONS
    fi
  fi
  mount_readonly "$agents_source" "$agents"

  local name
  for name in pstack-models.md rules skills plugins; do
    mount_readonly "$HOME/.codex/$name"
  done
}

configure_antigravity() {
  # Without a Secret Service in the container, agy keeps its login in this file. A host whose agy
  # also falls back to it shares its login, as with Codex.
  copy_if_newer "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" \
    "$sandbox_home/.gemini/antigravity-cli/antigravity-oauth-token"
  # agy saves trust, model and /config choices here; Home Manager re-merges Nix's keys on each switch.
  seed_if_empty "$HOME/.gemini/antigravity-cli/settings.json" "$sandbox_home/.gemini/antigravity-cli/settings.json"

  mount_readonly "$HOME/.gemini/GEMINI.md"
  mount_readonly "$HOME/.gemini/config/skills"
  if [[ -n ${AGENT_SANDBOX_AGY_RULES:-} && -d $AGENT_SANDBOX_AGY_RULES ]]; then
    if [[ -f $sandbox_home/.gemini/config/AGENTS.md && ! -L $sandbox_home/.gemini/config/AGENTS.md && ! -s $sandbox_home/.gemini/config/AGENTS.md ]]; then
      rm -f -- "$sandbox_home/.gemini/config/AGENTS.md"
    fi
    local gemini_rules=$orca_relay/gemini-rules rule base
    mkdir -p "$gemini_rules"
    if [[ -d $HOME/.gemini/config/rules ]]; then
      for rule in "$HOME/.gemini/config/rules"/*.md; do
        [[ -f $rule ]] || continue
        cp -L -- "$rule" "$gemini_rules/$(basename "$rule")"
      done
    fi
    for rule in "$AGENT_SANDBOX_AGY_RULES"/*.md; do
      [[ -f $rule ]] || continue
      base=$(basename "$rule")
      if [[ ! -e $gemini_rules/$base ]]; then
        cp -L -- "$rule" "$gemini_rules/$base"
      fi
    done
    mount_readonly "$gemini_rules" "$HOME/.gemini/config/rules"
  else
    mount_readonly "$HOME/.gemini/config/rules"
    mount_readonly "$AGENT_SANDBOX_INSTRUCTIONS" "$HOME/.gemini/config/AGENTS.md"
  fi
}

files_equal() {
  [[ -f $1 && -f $2 ]] && [[ $(sha256sum <"$1") == "$(sha256sum <"$2")" ]]
}

emit_without_frontmatter() {
  local file=$1 line in_fm=0 found_end=0 skipping_blank=0
  IFS= read -r line <"$file" || return 0
  if [[ $line != '---' ]]; then
    cat "$file"
    return 0
  fi
  while IFS= read -r line || [[ -n $line ]]; do
    if ((in_fm == 0)); then
      in_fm=1
      continue
    fi
    if ((found_end == 0)); then
      if [[ $line == '---' ]]; then
        found_end=1
        skipping_blank=1
      fi
      continue
    fi
    if ((skipping_blank == 1)); then
      [[ -z $line ]] && continue
      skipping_blank=0
    fi
    printf '%s\n' "$line"
  done <"$file"
  if ((found_end == 0)); then
    cat "$file"
  fi
}

configure_alternate_account_instructions() {
  local account_home=$1 resolved_account default_dir
  resolved_account=$(realpath -m -- "$account_home")
  case $agent in
    codex)
      default_dir=$(realpath -m -- "$HOME/.codex")
      [[ $resolved_account == "$default_dir" ]] && return 0
      local host_agents=$HOME/.codex/AGENTS.md
      local combined=$orca_relay/codex-alt-instructions.md
      local sys_config=$orca_relay/codex-system-config.toml
      local include_host=1
      if [[ ! -f $host_agents || ! -s $host_agents ]]; then
        include_host=0
      elif files_equal "$host_agents" "$account_home/AGENTS.override.md" ||
        files_equal "$host_agents" "$account_home/AGENTS.md"; then
        include_host=0
      fi
      : >"$combined"
      if ((include_host == 1)); then
        cat "$host_agents" >>"$combined"
      fi
      if [[ -f $AGENT_SANDBOX_INSTRUCTIONS && -s $AGENT_SANDBOX_INSTRUCTIONS ]]; then
        if [[ -s $combined ]]; then
          printf '\n' >>"$combined"
        fi
        cat "$AGENT_SANDBOX_INSTRUCTIONS" >>"$combined"
      fi
      if [[ -s $combined ]]; then
        {
          printf 'developer_instructions = '
          jq -Rs . <"$combined"
          # This mount hides the image's own /etc/codex/config.toml.
          cat "$AGENT_SANDBOX_CODEX_SYSTEM_CONFIG"
        } >"$sys_config"
        mounts+=(--volume "$sys_config:/etc/codex/config.toml:ro")
      fi
      ;;
    claude)
      default_dir=$(realpath -m -- "$HOME/.claude")
      [[ $resolved_account == "$default_dir" ]] && return 0
      local host_claude=$HOME/.claude/CLAUDE.md
      local managed=$orca_relay/claude-managed-CLAUDE.md
      : >"$managed"
      if [[ -f $host_claude && -s $host_claude ]] &&
        ! files_equal "$host_claude" "$account_home/CLAUDE.md"; then
        cat "$host_claude" >>"$managed"
      fi
      if [[ -d $HOME/.claude/rules ]]; then
        local rule base
        for rule in "$HOME/.claude/rules"/*.md; do
          [[ -f $rule ]] || continue
          base=$(basename "$rule")
          if [[ -f $account_home/rules/$base ]]; then
            continue
          fi
          if [[ -s $managed ]]; then
            printf '\n' >>"$managed"
          fi
          emit_without_frontmatter "$rule" >>"$managed"
        done
      fi
      if [[ -f $AGENT_SANDBOX_INSTRUCTIONS && -s $AGENT_SANDBOX_INSTRUCTIONS ]]; then
        if [[ -s $managed ]]; then
          printf '\n' >>"$managed"
        fi
        cat "$AGENT_SANDBOX_INSTRUCTIONS" >>"$managed"
      fi
      if [[ -s $managed ]]; then
        mounts+=(--volume "$managed:/etc/claude-code/CLAUDE.md:ro")
      fi
      ;;
  esac
}

configure_opencode() {
  local config=$HOME/.config/opencode/opencode.json
  local source=$config
  # OpenCode merges the image's MCP servers with the user's host-only entries.
  if [[ -f $config ]] && grep -Fq 'http://127.0.0.1:7781/mcp' "$config"; then
    source=$orca_relay/opencode.json
    jq 'del(.mcp.servers["discord-context"])' "$config" >"$source"
  fi
  mount_readonly "$source" "$config"

  local name
  for name in AGENTS.md skills; do
    mount_readonly "$HOME/.config/opencode/$name"
  done
}

# Its settings, MCP servers and sandbox instructions are in the image's /etc/grok. The sync that
# gives the sandbox Claude's login gives it Grok's too.
configure_grok() {
  local name
  for name in AGENTS.md rules skills; do
    mount_readonly "$HOME/.grok/$name"
  done
}

# Proton and the Steam Linux Runtimes a sandbox client installs before launching a game, which
# the sandbox keeps its own copies of so that it never rewrites the host's.
is_steam_tool() {
  case $1 in
    Proton* | SteamLinuxRuntime* | "Steamworks Shared") return 0 ;;
    *) return 1 ;;
  esac
}

seed_steam_tool() (
  local source=$steam_common/$1 dest=$steam_tools/$1 manifest=$2 copy=$3 stage
  if [[ -e $dest || -L $dest ]] && ! plain_dir "$dest"; then
    echo "agent-sandbox: invalid Steam tool directory: $dest" >&2
    return 1
  fi
  if ! plain_dir "$source" || [[ -z $(ls -A -- "$source") || -n $(ls -A -- "$dest" 2>/dev/null) ]]; then
    return 0
  fi
  stage=$(mktemp -d "$steam_tools/.seed.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  cp -a --reflink=auto -- "$source" "$stage/tool"
  copy_steam_manifest "$manifest" "$copy"
  mv -T -- "$stage/tool" "$dest"
)

copy_steam_manifest() (
  local manifest=$1 copy=$2 temporary
  temporary=$(mktemp "${copy}.XXXXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  sed -E 's/^(\s*"AutoUpdateBehavior"\s+)"[0-9]+"/\1"1"/' "$manifest" >"$temporary"
  mv -T -- "$temporary" "$copy"
)

configure_steam() (
  local root
  root=$(readlink -f "$HOME/.steam/root" 2>/dev/null) || return 0
  if [[ ! -d $root/steamapps ]]; then
    return 0
  fi
  local dst=$sandbox_home/.local/share/Steam
  prepare_mount_point "$sandbox_home" dir .local/share/Steam/steamapps

  # Keep the sandbox client's manifests independent of the host's and prevent
  # automatic updates of installed games. Private tools keep their own manifests
  # after the initial seed, so Steam can update them independently.
  local manifest copy installdir settings
  for manifest in "$root"/steamapps/appmanifest_*.acf; do
    [[ -f $manifest ]] || continue
    installdir=$(sed -nE 's/^\s*"installdir"\s+"([^"/]+)"\s*$/\1/p' "$manifest")
    copy=$dst/steamapps/${manifest##*/}
    if is_steam_tool "$installdir"; then
      if grep -Eq '^\s*"StateFlags"\s+"4"\s*$' "$manifest"; then
        seed_steam_tool "$installdir" "$manifest" "$copy"
      fi
      if [[ -z $(ls -A -- "$steam_tools/$installdir" 2>/dev/null) ]]; then
        rm -f "$copy"
      fi
      continue
    fi
    if [[ ! -f $copy || $manifest -nt $copy ]]; then
      copy_steam_manifest "$manifest" "$copy"
    fi
  done
  local hotfix=$steam_tools/Proton\ Hotfix
  if plain_dir "$hotfix" && [[ -x $hotfix/proton ]]; then
    settings=$(mktemp "$hotfix/.user_settings.XXXXXXXX")
    trap 'rm -f -- "$settings"' EXIT
    printf '%s\n' 'user_settings = {' \
      '    "PROTON_HIDE_NVIDIA_GPU": "1",' \
      '    "PROTON_DISABLE_NVAPI": "1",' \
      '}' >"$settings"
    mv -T -- "$settings" "$hotfix/user_settings.py"
  fi
)

# Keys for serving SSH sessions from the container. Only the host key and the
# client's public key go into the container.
configure_ssh() {
  mkdir -p "$ssh_dir"
  chmod 700 "$ssh_dir"
  local key
  for key in host client; do
    if [[ ! -f $ssh_dir/${key}_ed25519 ]]; then
      ssh-keygen -q -t ed25519 -N '' -C "agent-sandbox-$key" -f "$ssh_dir/${key}_ed25519"
    fi
  done
  cp "$ssh_dir/client_ed25519.pub" "$ssh_dir/authorized_keys"
  printf 'agent-sandbox %s\n' "$(<"$ssh_dir/host_ed25519.pub")" >"$ssh_dir/known_hosts"
}

write_accounts() {
  printf 'root:x:0:0::/root:/bin/sh\n%s:x:%s:%s::%s:/bin/bash\n' "$user" "$uid" "$gid" "$HOME" >"$data/passwd"
  printf 'root:x:0:\n%s:x:%s:%s\n' "$group" "$gid" "$user" >"$data/group"
}

# Host ports every container publishes, including created ones that don't listen yet.
reserved_ports=" "
read_reserved_ports() {
  local ids
  mapfile -t ids < <(docker ps -aq)
  reserved_ports=" "
  if [[ ${#ids[@]} -gt 0 ]]; then
    reserved_ports+=$(docker container inspect --format \
      '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{{.HostPort}} {{end}}{{end}}' "${ids[@]}" |
      tr '\n' ' ')
  fi
}

free_port() {
  local port=$1
  local last=${2:-65535}
  for (( ; port <= last; port++)); do
    if [[ $reserved_ports != *" $port "* ]] && ! (: <"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      echo "$port"
      return
    fi
  done
  return 1
}

# A process as its PID and start time, which a reused PID doesn't share. Fails once it has exited.
process_identity() {
  local stat fields
  { stat=$(<"/proc/$1/stat"); } 2>/dev/null || return 1
  read -ra fields <<<"${stat##*) }"
  [[ ${fields[0]} != [ZX] ]] && printf '%s:%s\n' "$1" "${fields[19]}"
}

# dockerd's live-restore keeps containers running while it restarts, but drops the attached client,
# so removal waits for it to answer again.
remove_container() {
  local error deadline=$((SECONDS + 30))
  until error=$(docker rm --force "$1" 2>&1 >/dev/null) || [[ $error == *"No such container"* ]]; do
    if ((SECONDS >= deadline)); then
      echo "agent-sandbox: could not remove container $1: $error" >&2
      return 1
    fi
    sleep 0.25
  done
}

# A launcher killed before its cleanup leaves its agent running, and that agent keeps its
# conversation locked: Codex refuses to resume a thread another process has open.
remove_abandoned_containers() {
  local id launcher
  while read -r id launcher; do
    if [[ $launcher =~ ^([0-9]+):[0-9]+$ ]] &&
      [[ $(process_identity "${BASH_REMATCH[1]}") != "$launcher" ]]; then
      echo "agent-sandbox: removing container $id, whose launcher has exited" >&2
      remove_container "$id" || true
    fi
  done < <(docker ps --all --no-trunc --filter label=agent-sandbox.launcher \
    --format '{{.ID}} {{.Label "agent-sandbox.launcher"}}')
}

cleanup() {
  trap - EXIT
  # The desktop owns the launcher, not the container's PID namespace. Stop the
  # container explicitly on cancellation or Orca exit, even if stdin is held open.
  if [[ -n ${cid:-} ]]; then
    # Orca reads this process's exit as the agent's, so a second signal must not cut this short.
    trap '' HUP INT TERM
    remove_container "$cid" || true
    trap 'exit 130' INT
    trap 'exit 143' HUP TERM
  fi
  if [[ -n ${steam_network:-} ]]; then
    docker network rm "$steam_network" >/dev/null 2>&1 || true
  fi
  if declare -F egress_cleanup >/dev/null; then
    egress_cleanup
  fi
  # The runner removes the sandboxes and stacks this one started before it exits.
  if [[ -n ${runner_pid:-} ]]; then
    kill "$runner_pid" 2>/dev/null || true
    wait "$runner_pid" 2>/dev/null || true
  fi
  if [[ -n ${runner_dir:-} ]]; then
    rm -f -- "$runner_dir/runner.sock" "$runner_dir/runner.log"
    rmdir -- "$runner_dir" 2>/dev/null || true
  fi
  if [[ -n ${dev_bin_pid:-} ]]; then
    kill "$dev_bin_pid" 2>/dev/null || true
    wait "$dev_bin_pid" 2>/dev/null || true
  fi
  if [[ -n ${dev_bin_socket_dir:-} ]]; then
    rm -f -- "$dev_bin_socket_dir/dev-bin.sock" "$dev_bin_log" "$dev_bin_log.1" "$dev_bin_log.stderr"
    rmdir -- "$dev_bin_socket_dir" 2>/dev/null || true
  fi
  if [[ -n ${orca_relay_pid:-} ]]; then
    kill "$orca_relay_pid" 2>/dev/null || true
    wait "$orca_relay_pid" 2>/dev/null || true
  fi
  if [[ -n ${orca_relay:-} ]]; then
    rm -rf -- "$orca_relay"
  fi
  if [[ -n ${orca_relay_staged:-} ]]; then
    rm -rf -- "$orca_relay_staged"
  fi
  if [[ -n ${display_state:-} ]]; then
    rm -rf -- "$display_state"
  fi
  remove_tmp "$container_tmp"
}

remove_tmp() {
  chmod -R u+w -- "$1" 2>/dev/null || true
  rm -rf -- "$1"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

# The egress gate binds /run/agent-broker/egress-gate/sandbox/<instance>/proxy.sock, and a Unix
# socket path holds at most 107 bytes, so an instance name keeps within 56 characters. A long
# default keeps its start and a digest of the whole; a name the caller chose must already fit.
instance_name() {
  local alias=$1 suffix=-$$ name digest kept
  if [[ -n ${AGENT_SANDBOX_NAME:-} ]]; then
    name=$AGENT_SANDBOX_NAME
  else
    name=agent-sandbox-$alias$suffix
    if ((${#name} > 56)); then
      digest=$(printf '%s' "$alias" | sha256sum)
      kept=${alias:0:$((33 - ${#suffix}))}
      name=agent-sandbox-${kept%"${kept##*[!-._]}"}-${digest:0:8}$suffix
    fi
  fi
  if ((${#name} > 56)); then
    echo "agent-sandbox: sandbox name $name is longer than 56 characters" >&2
    return 1
  fi
  printf '%s\n' "$name"
}

run_participation_sandbox() {
  local part_home account_variable account_home name
  local -a account_args=()
  mkdir -p "$data" "$tmp_root"
  mkdir -m 700 "$container_tmp" "$container_tmp/work" "$container_tmp/home"
  part_home=$container_tmp/home
  printf 'root:x:0:0::/root:/bin/sh\n%s:x:%s:%s::%s:/bin/bash\n' "$user" "$uid" "$gid" "$HOME" >"$container_tmp/passwd"
  printf 'root:x:0:\n%s:x:%s:%s\n' "$group" "$gid" "$user" >"$container_tmp/group"

  case $agent in
    codex) account_variable=CODEX_HOME ;;
    claude) account_variable=CLAUDE_CONFIG_DIR ;;
    antigravity) account_variable= ;;
  esac
  if [[ $agent == antigravity ]]; then
    # Only the sandbox's agy login: no settings, MCP servers, plugins, skills or conversations, and
    # no --dangerously-skip-permissions, so the decision's own deny-all policy holds.
    prepare_mount_point "$sandbox_home" dir .gemini/antigravity-cli
    copy_if_newer "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" \
      "$sandbox_home/.gemini/antigravity-cli/antigravity-oauth-token" || exit 2
    if [[ -L $sandbox_home/.gemini || -L $sandbox_home/.gemini/antigravity-cli ||
      -L $sandbox_home/.gemini/antigravity-cli/antigravity-oauth-token ]]; then
      echo "agent-sandbox: refusing symlink in sandbox Antigravity credentials" >&2
      exit 2
    fi
    mkdir -m 700 "$part_home/.gemini" "$part_home/.gemini/antigravity-cli"
    if [[ -f $sandbox_home/.gemini/antigravity-cli/antigravity-oauth-token ]]; then
      install -m 600 -- "$sandbox_home/.gemini/antigravity-cli/antigravity-oauth-token" \
        "$part_home/.gemini/antigravity-cli/antigravity-oauth-token"
    fi
  elif [[ -n ${!account_variable:-} ]]; then
    account_home=${!account_variable}
    if [[ $account_home != /* || -L $account_home || ! -d $account_home || $account_home == *:* ]] || protected_mount "$account_home"; then
      echo "agent-sandbox: invalid $account_variable directory" >&2
      exit 2
    fi
    if [[ $account_home == "$HOME"/* ]]; then
      prepare_mount_point "$part_home" dir "${account_home#"$HOME"/}"
    fi
    account_args+=(--env "$account_variable=$account_home" --volume "$account_home:$account_home")
  elif [[ $agent == claude ]]; then
    prepare_mount_point "$sandbox_home" dir .claude
    if ! timeout --kill-after=5 10 "$AGENT_SANDBOX_SYNC_CREDENTIALS" "$sandbox_home" 8>&-; then
      echo "agent-sandbox: could not check the sandbox's Claude login" >&2
      exit 1
    fi
    if [[ -L $sandbox_home/.claude || -L $sandbox_home/.claude/.credentials.json ]]; then
      echo "agent-sandbox: refusing symlink in sandbox Claude credentials" >&2
      exit 2
    fi
    mkdir -m 700 "$part_home/.claude"
    if [[ -f $sandbox_home/.claude/.credentials.json ]]; then
      install -m 600 -- "$sandbox_home/.claude/.credentials.json" "$part_home/.claude/.credentials.json"
    fi
    # The sync above skips a home whose lock is busy, which may still hold a refresh token.
    if ! timeout --kill-after=5 10 "$AGENT_SANDBOX_SYNC_CREDENTIALS" "$part_home" 8>&-; then
      echo "agent-sandbox: could not check the sandbox's Claude login" >&2
      exit 1
    fi
    if [[ ! -L $sandbox_home/.claude.json && -f $sandbox_home/.claude.json ]] &&
      jq -e '{hasCompletedOnboarding: true} + (if (.oauthAccount | type) == "object" then {oauthAccount} else {} end)' \
        "$sandbox_home/.claude.json" >"$part_home/.claude.json" 2>/dev/null; then
      chmod 600 "$part_home/.claude.json"
    else
      printf '{"hasCompletedOnboarding":true}\n' >"$part_home/.claude.json"
      chmod 600 "$part_home/.claude.json"
    fi
  else
    prepare_mount_point "$sandbox_home" dir .codex
    copy_if_newer "$HOME/.codex/auth.json" "$sandbox_home/.codex/auth.json" || exit 2
    if [[ -L $sandbox_home/.codex || -L $sandbox_home/.codex/auth.json ]]; then
      echo "agent-sandbox: refusing symlink in sandbox Codex credentials" >&2
      exit 2
    fi
    mkdir -m 700 "$part_home/.codex"
    if [[ -f $sandbox_home/.codex/auth.json ]]; then
      install -m 600 -- "$sandbox_home/.codex/auth.json" "$part_home/.codex/auth.json"
    fi
  fi

  workdir=/tmp/work
  sandbox_instance=$(instance_name "participation-$agent") || exit 2
  preview_address=127.0.0.1
  egress_args=()
  egress_runner_args=()
  # shellcheck source=/dev/null
  source "$AGENT_SANDBOX_EGRESS_LIB"

  args=(
    --rm
    --init
    --name "$sandbox_instance"
    --hostname agent-sandbox
    --user "$uid:$gid"
    --cap-drop ALL
    --security-opt no-new-privileges
    --security-opt "seccomp=$AGENT_SANDBOX_SECCOMP"
    --pids-limit 512
    --cgroup-parent agent-sandbox.slice
    --oom-score-adj 500
    --volume "$container_tmp:/tmp"
    --tmpfs "$runtime:mode=0700,uid=$uid,gid=$gid"
    --volume /nix/store:/nix/store:ro
    --volume "$container_tmp/passwd:/etc/passwd:ro"
    --volume "$container_tmp/group:/etc/group:ro"
    --volume /etc/localtime:/etc/localtime:ro
    --volume "$part_home:$HOME"
    --workdir /tmp/work
    --env HOME
    --env USER="$user"
    --env XDG_RUNTIME_DIR="$runtime"
    --env AGENT_SANDBOX_INSTANCE="$sandbox_instance"
    --env AGENT_SANDBOX_IMAGE_TAG="${image_ref#agent-sandbox:}"
    --env AGENT_SANDBOX_PARTICIPATION=1
    --env ORCA_AGENT_HOOKS_DISABLED=1
  )
  if [[ $agent == claude ]]; then
    for name in \
      CLAUDE_CODE_ENTRYPOINT CLAUDE_AGENT_SDK_VERSION \
      ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS \
      CLAUDE_CODE_OAUTH_TOKEN AWS_BEARER_TOKEN_BEDROCK; do
      if [[ -v $name ]]; then
        args+=(--env "$name=${!name}")
      fi
    done
  fi
  args+=("${account_args[@]}" --interactive)

  case $agent in
    claude) set -- claude "$@" ;;
    codex) set -- codex "$@" ;;
    antigravity) set -- agy "$@" ;;
  esac

  if ! docker image inspect "$image_ref" >/dev/null 2>&1; then
    "$AGENT_SANDBOX_IMAGE" | docker load >/dev/null
  fi
  egress_init
  args+=("${egress_args[@]}")
  publish_args=()
  if [[ -n $egress ]]; then
    egress_publish
  fi
  cid=
  remove_abandoned_containers
  if ! cid=$(docker create --label "agent-sandbox.launcher=$(process_identity $$)" "${args[@]}" "${publish_args[@]}" "$image_ref" "$@"); then
    echo "agent-sandbox: could not create the sandbox container" >&2
    exit 1
  fi
  docker start --attach --interactive "$cid"
}

if [[ -n $participation ]]; then
  run_participation_sandbox "$@"
  exit
fi

if [[ -n $steam_workspace ]]; then
  prepare_steam_home "$steam_state"
  exec 8>"$steam_state_root/.${steam_state##*/}.lock"
  if ! flock -n 8; then
    echo "agent-sandbox: a sandbox is already running for $steam_workspace, which keeps its own home" >&2
    exit 2
  fi
fi
if [[ -n $steam ]]; then
  prepare_mount_point "$data" dir "steam-workspaces/${steam_state##*/}/tools"
  chmod 700 -- "$steam_state_root" "$steam_state"
fi
prepare_mount_point "$sandbox_home" dir .claude .codex .config/git .gemini/antigravity-cli .gemini/config .grok
# OpenCode ran from the shared home in private workspaces until every agent took their home, so the
# first OpenCode launch there takes a copy of its sessions. Sandboxes write the shared home, so a
# symlink in it is refused rather than followed, and SQLite opens the database read-only.
adopt_opencode_data() {
  local from=$data/home/.local/share/opencode to=$sandbox_home/.local/share/opencode stage name
  [[ ! -e $to && ! -L $to ]] && plain_dir "$from" || return 0
  for name in opencode.db opencode.db-wal opencode.db-shm; do
    if [[ -L $from/$name ]] || { [[ -e $from/$name ]] && [[ ! -f $from/$name ]]; }; then
      echo "agent-sandbox: not copying OpenCode's sessions: $from/$name isn't a regular file" >&2
      return 0
    fi
  done
  [[ -f $from/opencode.db ]] || return 0
  prepare_mount_point "$sandbox_home" dir .local/share
  stage=$(mktemp -d "$sandbox_home/.local/share/.opencode.XXXXXXXX")
  if cp -a --no-dereference -- "$from/." "$stage/" && rm -f -- "$stage"/opencode.db* &&
    sqlite3 -readonly "$from/opencode.db" ".backup '$stage/opencode.db'"; then
    mv -T -- "$stage" "$to"
    echo "agent-sandbox: copied OpenCode's sessions from the shared home" >&2
  else
    rm -rf -- "$stage"
    echo "agent-sandbox: could not copy OpenCode's sessions from the shared home" >&2
  fi
}
if [[ $agent == opencode && -n $steam_workspace ]]; then
  adopt_opencode_data
fi
for dir in "${shared[@]}" "$nix_repo"; do
  mkdir -p "$dir"
  sandbox_mount_point "$dir"
done
mkdir -p "$media"
if [[ -n $work ]]; then
  model_stores=()
else
  mkdir -p "$model_root" 2>/dev/null || true
  if [[ $tiered_models == 1 ]]; then
    if [[ -d $model_root ]]; then
      sandbox_mount_point "$model_root"
      mounts+=(--mount "type=bind,src=$model_root,dst=$model_root,readonly,bind-recursive=disabled")
    fi
    if [[ -d $model_root/source-by-name ]]; then
      # This child mount lands on the model root, not the shared home.
      prepare_mount_point "$model_root" dir by-name
      mounts+=(--mount "type=bind,src=$model_root/source-by-name,dst=$model_root/by-name,readonly,bind-recursive=disabled")
    fi
  else
    mount_readonly "$model_root"
  fi
fi
# The shared s&box SDK, read-only both where it was built and at a fixed path; its tools give
# every editor, game and server process a writable overlay of its own. Only a plain directory
# inside a shared mount qualifies, so a replaced path exposes nothing sandboxes can't already read.
if [[ -z $work && -s $HOME/.config/agent-sandbox/sbox-root ]]; then
  sbox_root=$(<"$HOME/.config/agent-sandbox/sbox-root")
  sbox_shared=
  for dir in "${shared[@]}"; do
    if [[ $sbox_root == "$dir"/* ]]; then
      sbox_shared=1
    fi
  done
  if [[ -n $sbox_shared && $sbox_root != *[:,]* && -d $sbox_root/game ]] && plain_dir "$sbox_root" &&
    ! protected_path "$sbox_root"; then
    mounts+=(--volume "$sbox_root:$sbox_root:ro" --volume "$sbox_root:/opt/sbox:ro")
  else
    echo "agent-sandbox: not mounting the s&box SDK: $sbox_root is not a plain SDK directory in a shared mount" >&2
  fi
fi
# Entering a store triggers its automount. A store that must be a mount is bound only while
# a filesystem other than autofs is mounted on it, never the directory beneath.
store_mounted() {
  local store=$1 mounted
  for mounted in "${mounted_model_stores[@]}"; do
    if [[ $mounted == "$store" ]]; then
      local types
      types=$(findmnt -rn -M "$store" -o FSTYPE) || return 1
      grep -qvx autofs <<<"$types"
      return
    fi
  done
}
for store in "${model_stores[@]}"; do
  if [[ -n $store ]] && timeout 15 test -d "$store/." && store_mounted "$store"; then
    mount_readonly "$store"
  fi
done
# Files the relay stages for Orca go on disk, not in the runtime directory's memory.
orca_staged=$data/orca-staged
mkdir -p "$orca_relay_dir" "$orca_relays" "$orca_staged"
chmod 700 "$orca_relay_dir" "$orca_relays" "$orca_staged"
for dir in "$orca_relays"/relay.*/ "$orca_staged"/relay.*/; do
  dir=${dir%/}
  pid=${dir##*/relay.}
  if [[ -d $dir && (! $pid =~ ^[0-9]+$ || ! -d /proc/$pid) ]]; then
    rm -rf -- "$dir"
  fi
done
orca_relay=$orca_relays/relay.$$
orca_relay_staged=$orca_staged/relay.$$
rm -rf -- "$orca_relay" "$orca_relay_staged"
mkdir -m 700 "$orca_relay" "$orca_relay/data"
if [[ -z $work ]]; then
  # The host's basalt-a3b-bridge.socket listens in here; made now so a later start still reaches
  # this sandbox.
  mkdir -p "$basalt_bridge_dir"
  chmod 700 "$basalt_bridge_dir"
fi
if [[ $tiered_models == 1 ]]; then
  mkdir -p "$model_stage_dir"
  chmod 700 "$model_stage_dir"
fi
mkdir -p "$gallery_registry"
sandbox_mount_point "$gallery_registry"
mkdir -p "$codex_socket_dir"
chmod 700 "$codex_socket_dir"
# A launcher killed before its cleanup leaves its directory behind.
mkdir -p "$tmp_root"
for dir in "$tmp_root"/*/; do
  dir=${dir%/}
  if [[ ! ${dir##*/} =~ ^[0-9]+$ ]] || ! kill -0 "${dir##*/}" 2>/dev/null; then
    remove_tmp "$dir"
  fi
done
sandbox_mount_point "$media"
configure_ssh
write_accounts

# Codex and Grok read it directly; the Claude and Antigravity skill folders link into it.
mount_readonly "$HOME/.agents/skills"
configure_claude
configure_codex
if [[ -z $work ]]; then
  configure_antigravity
  configure_opencode
  configure_grok
  prepare_mount_point "$HOME" dir .local/share/Steam/steamapps/common
  sandbox_mount_point "$steam_common"
fi
if [[ -n $steam ]]; then
  configure_steam
  if plain_dir "$steam_workshop"; then
    sandbox_mount_point "$steam_workshop"
  fi
fi

sandbox_instance=$(instance_name "$(basename "$workdir")") || exit 2

# Preview ports are published on every interface, and their URLs use the LAN
# address, so the links also open on other devices.
preview_address=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
preview_address=${preview_address:-127.0.0.1}

egress_args=()
egress_runner_args=()
# shellcheck source=/dev/null
source "$AGENT_SANDBOX_EGRESS_LIB"

# The runner is this sandbox's only way to the host engine: disposable sibling sandboxes and
# review Compose stacks, which it labels with this instance and removes when the sandbox goes.
docker_socket=/run/docker.sock
if [[ ${DOCKER_HOST:-} == unix://* ]]; then
  docker_socket=${DOCKER_HOST#unix://}
fi
mkdir -p "$runtime/agent-sandbox-runner"
chmod 700 "$runtime/agent-sandbox-runner"
runner_dir=$(mktemp -d "$runtime/agent-sandbox-runner/XXXXXXXX")
runner_roots=()
for dir in "$HOME/projects" "$HOME/projects-archive" "$HOME/orca/workspaces" "$HOME/.orca/bots"; do
  runner_roots+=(--root "$dir")
done
for dir in "${protected_homes[@]}" "$steam_state_root"; do
  runner_roots+=(--deny "$dir")
done
if [[ -n $work ]]; then
  runner_host_args=(--no-steam --no-gpu)
else
  runner_host_args=(--no-steam)
fi

# Orca shows the display from wayvnc's socket in display/, the only part the container sees, and
# ties the sandbox to the chat or terminal that started it through the launcher's pid. instance
# changes with every launch, so a display token never outlives the sandbox it was made for.
display_state=$runtime/agent-sandbox-display/$sandbox_instance
rm -rf -- "$display_state"
mkdir -p "$display_state/display"
chmod 700 "$runtime/agent-sandbox-display" "$display_state" "$display_state/display"
echo $$ >"$display_state/launcher.pid"
od -An -N16 -tx1 /dev/urandom | tr -d ' \n' >"$display_state/instance"

# Docker can't create a mount point inside the read-only profile, so make each one there first.
orca_mount_point() {
  local path=$1
  if [[ $path == "$orca_data"/* ]]; then
    prepare_mount_point "$orca_relay/data" dir "${path#"$orca_data"/}"
  else
    sandbox_mount_point "$path"
  fi
}
args=(
  --rm
  --init
  --name "$sandbox_instance"
  --hostname agent-sandbox
  --user "$uid:$gid"
  --cap-drop ALL
  --security-opt no-new-privileges
  # Steam's crash reporter would upload sandbox client dumps to Valve.
  --add-host crash.steampowered.com:0.0.0.0
  --add-host crash.steampowered.com:::
  --pids-limit 8192
  # Memory limits come from the slice, which reclaims before it kills.
  --cgroup-parent agent-sandbox.slice
  # The container's cgroup namespace hides the shared parent limit and usage.
  --mount "type=bind,src=/sys/fs/cgroup/agent.slice/agent-sandbox.slice,dst=/run/agent-sandbox-cgroup,readonly"
  # The parent also bounds the host's Nix builds alongside every sandbox.
  --mount "type=bind,src=/sys/fs/cgroup/agent.slice,dst=/run/agent-cgroup,readonly"
  # No Docker cpuset: the slice's AllowedCPUs changes while a game runs, and a
  # container's own cpuset would pin it to whatever was set at launch.
  # Under host-wide OOM, kill sandbox processes before the desktop's.
  --oom-score-adj 500
  --shm-size 2g
  --volume "$container_tmp:/tmp"
  --tmpfs "$runtime:mode=0700,uid=$uid,gid=$gid"
  --mount "type=bind,src=$gallery_registry,dst=$gallery_registry"
  --volume /nix/store:/nix/store:ro
  --volume /nix/var/nix/daemon-socket:/nix/var/nix/daemon-socket
  --volume "$data/passwd:/etc/passwd:ro"
  --volume "$data/group:/etc/group:ro"
  --volume /etc/localtime:/etc/localtime:ro
  --volume "$sandbox_home:$HOME"
  --workdir "$workdir"
  --env HOME
  --env USER="$user"
  --env TERM
  --env COLORTERM
  --env AGENT_SANDBOX_INSTANCE="$sandbox_instance"
  --env AGENT_SANDBOX_IMAGE_TAG="${image_ref#agent-sandbox:}"
  --env AGENT_SANDBOX_RUNNER_SOCKET=/run/agent-sandbox-runner/runner.sock
  --volume "$runner_dir:/run/agent-sandbox-runner:ro"
  --env AGENT_SANDBOX_RENDERERS
  --env AGENT_SANDBOX_DISPLAY="$display"
  --env XDG_RUNTIME_DIR="$runtime"
  --env DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus"
  --env SWAYSOCK="$runtime/sway.sock"
  --volume "$display_state/display:/run/agent-display"
)
if [[ -z $work ]]; then
  if [[ -d $dory_bridge_dir ]]; then
    args+=(--mount "type=bind,src=$dory_bridge_dir,dst=/run/dory2,readonly")
  fi
  if [[ -d $memory_service_dir ]]; then
    args+=(
      --mount "type=bind,src=$memory_service_dir,dst=/run/agent-memory,readonly"
      --env AGENT_MEMORY_SOCKET=/run/agent-memory/agent-memory.sock
    )
  fi
  # The driver adds GLCache to a configured cache path but never creates the path itself: without
  # it, it silently caches nothing.
  prepare_mount_point "$sandbox_home" dir .cache/nvidia
  args+=(
    --device nvidia.com/gpu=all
    --mount "type=bind,src=$basalt_bridge_dir,dst=/run/basalt-a3b-bridge,readonly"
    --env MODEL_ROOT="$model_root"
    --env LOCAL_MODELS_READ_ONLY=1
    --env HF_HUB_CACHE="$model_root/huggingface"
    --env IMG2VIDEO_MODELS="$model_root/by-name/img2video"
    --env SAM="$model_root/by-name/sam3.1"
    --env CUDA_CACHE_MAXSIZE=4294967296
    # The driver's GL and Vulkan shader cache, in the home the weekly clean keeps and bounded
    # by the driver; it keys entries by driver and GPU and opens a file of its own
    # for a process that finds another's in use.
    --env __GL_SHADER_DISK_CACHE=1
    --env __GL_SHADER_DISK_CACHE_PATH="$HOME/.cache/nvidia"
    --env __GL_SHADER_DISK_CACHE_SIZE=4294967296
  )
  if [[ $tiered_models == 1 ]]; then
    # Read-only still lets the sandbox connect to the host's stage socket, and nothing else.
    args+=(--mount "type=bind,src=$model_stage_dir,dst=$model_stage_dir,readonly")
  fi
elif [[ -e /dev/dri/renderD128 ]]; then
  # The VM's virtual GPU, which the display and browsers render on; its node belongs to the
  # render group, which the container's user otherwise lacks.
  args+=(--device /dev/dri --group-add "$(stat -c %g /dev/dri/renderD128)")
fi
if [[ -n $steam ]]; then
  # Steam's FHS wrapper and Proton's pressure-vessel run bubblewrap, which needs
  # unprivileged user namespaces and an unmasked /proc to mount a fresh one.
  args+=(--security-opt seccomp=unconfined --security-opt systempaths=unconfined)
  # The container has no capabilities, so packet capture runs in a network namespace of its own,
  # which pasta connects through a tun device it creates there. Creating one needs CAP_NET_ADMIN
  # over the namespace, which a process has only in namespaces its own user namespace owns.
  if [[ -c /dev/net/tun ]]; then
    args+=(--device /dev/net/tun)
  fi
else
  args+=(--security-opt "seccomp=$AGENT_SANDBOX_SECCOMP")
fi

if signup_bot=$(mail_bot); then
  args+=(--env "AGENT_SANDBOX_SIGNUP_BOT=$signup_bot")
fi

# Forward only the specific Orca fields agents and hook scripts use, not the
# host environment. With a hook bridge socket, PATH switches to the Orca curl
# shim inside the container so hook URLs reach the desktop through the relay.
for name in \
  ORCA_PANE_KEY ORCA_TAB_ID ORCA_WORKTREE_ID ORCA_TERMINAL_HANDLE \
  ORCA_AGENT_LAUNCH_TOKEN ORCA_AGENT_HOOK_ENDPOINT \
  ORCA_AGENT_HOOK_PORT ORCA_AGENT_HOOK_TOKEN ORCA_AGENT_HOOK_ENV \
  ORCA_AGENT_HOOK_VERSION ORCA_AGENT_HOOK_TRANSPORT \
  ORCA_STRUCTURED_SESSION ORCA_AGENT_SESSION_ID ORCA_AGENT_SESSION_SPAWN_TOKEN \
  ORCA_USER_DATA_PATH ORCA_CLI_COMMAND ORCA_ENVIRONMENT \
  ORCA_CHAT_SCRATCH_DIR; do
  if [[ -v $name ]]; then
    args+=(--env "$name=${!name}")
  fi
done
# The Chat host has already selected Claude's account and scrubbed inherited
# credentials. Preserve that selection only for Claude, not other harnesses.
if [[ $agent == claude ]]; then
  for name in \
    CLAUDE_CODE_ENTRYPOINT CLAUDE_AGENT_SDK_VERSION \
    ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS \
    CLAUDE_CODE_OAUTH_TOKEN AWS_BEARER_TOKEN_BEDROCK; do
    if [[ -v $name ]]; then
      args+=(--env "$name=${!name}")
    fi
  done
fi
# Each launch's hook bridge has its own directory; a sandbox sees only its own.
if [[ -n ${ORCA_AGENT_HOOK_SOCKET:-} ]]; then
  hook_dir=${ORCA_AGENT_HOOK_SOCKET%/hook.sock}
  if [[ $hook_dir != "$orca_relay_dir"/session.* || ${hook_dir#"$orca_relay_dir"/} == */* ||
    $ORCA_AGENT_HOOK_SOCKET != "$hook_dir/hook.sock" ]] || ! plain_dir "$hook_dir"; then
    echo "agent-sandbox: refusing Orca hook socket outside $orca_relay_dir" >&2
    exit 2
  fi
  args+=(--env "PATH=$AGENT_SANDBOX_ORCA_PATH" --env "ORCA_AGENT_HOOK_SOCKET=$ORCA_AGENT_HOOK_SOCKET")
  args+=(--volume "$hook_dir:$hook_dir")
fi

# Host Claude in Tohru's and Chad's homes loads CLAUDE.md, rules, skills and commands from every
# parent directory, so the bots directory itself stays read-only and only the other homes in it
# are writable.
bots_dir=$HOME/.orca/bots
for dir in "${shared[@]}"; do
  if [[ $dir == "$bots_dir" ]]; then
    args+=(--volume "$dir:$dir:ro")
  else
    args+=(--volume "$dir:$dir")
  fi
done
for dir in "$bots_dir"/*/; do
  dir=${dir%/}
  if [[ $dir != *[:,]* ]] && plain_dir "$dir" && ! protected_path "$dir"; then
    args+=(--volume "$dir:$dir")
  fi
done
# Sandboxes may change the host's games, such as mods, and its Workshop content.
if [[ -n $steam ]]; then
  args+=(--volume "$steam_common:$steam_common")
  if plain_dir "$steam_workshop"; then
    args+=(--volume "$steam_workshop:$steam_workshop")
  fi
  for dir in "$steam_common"/*/; do
    dir=${dir%/}
    is_steam_tool "${dir##*/}" || continue
    tool_dir=$steam_tools/${dir##*/}
    if ! plain_dir "$dir" || ! prepare_mount_point "$steam_tools" dir "${dir##*/}"; then
      echo "agent-sandbox: invalid Steam tool directory: $tool_dir" >&2
      exit 2
    fi
    args+=(--volume "$tool_dir:$dir")
  done
  # A private home keeps its caches, pnpm's store too, which would otherwise sit at the root of
  # the shared project mounts.
  if [[ -n $steam_workspace ]]; then
    for name in npm_config_store_dir pnpm_config_store_dir; do
      args+=(--env "$name=$HOME/.local/share/pnpm/store")
    done
  fi
fi
nix_repo_mounts
for dir in "${protected_homes[@]}"; do
  if [[ -L $dir ]] || { [[ -e $dir ]] && ! plain_dir "$dir"; }; then
    echo "agent-sandbox: refusing to start: $dir is not a plain directory" >&2
    exit 2
  elif [[ -d $dir ]]; then
    args+=(--volume "$dir:$dir:ro")
  fi
done
args+=(
  --volume "$media:$media"
  --volume "$codex_socket_dir:/run/agent-sandbox-codex:ro"
  --volume "$ssh_dir/host_ed25519:/run/agent-sandbox-ssh/host_ed25519:ro"
  --volume "$ssh_dir/authorized_keys:/run/agent-sandbox-ssh/authorized_keys:ro"
)
# The media host's NFS share is automounted, and binding a directory inside it
# keeps it mounted while the sandbox runs. Skip it when the host is unreachable.
if [[ -z $work ]] && timeout 15 test -d "$media_share"; then
  args+=(--volume "$media_share:$media_share")
fi
if [[ -z $work ]] && timeout 15 test -d /mnt/media3 &&
  findmnt -rn -T /mnt/media3 -t nfs,nfs4 >/dev/null &&
  timeout 15 mkdir -p "$asset_archive"; then
  args+=(--mount "type=bind,src=$asset_archive,dst=$asset_archive")
fi
# The media host's library, read-only. Only the NFS mount itself is bound, never the automount
# point beneath it or anything the host mounts inside it; NFS submounts the container crosses into
# inherit the bind's read-only flag, and a user namespace can't clear it.
# Looking inside it mounts an idle automount. The share is a hard mount, so every access is bounded.
media_library=/mnt/media
if [[ -z $work ]] && timeout 15 test -d "$media_library/." &&
  [[ $(timeout 15 realpath -e -- "$media_library") == "$media_library" ]] &&
  findmnt -rn -M "$media_library" -o FSTYPE | grep -qxE 'nfs4?'; then
  args+=(--mount "type=bind,src=$media_library,dst=$media_library,readonly,bind-recursive=disabled")
fi
media_status=/mnt/media3/.media-inspect
if timeout 5 test -d "$media_status" && findmnt -rn -T "$media_status" -t nfs,nfs4 >/dev/null; then
  args+=(--mount "type=bind,src=$media_status,dst=/run/media-inspect,readonly")
fi
# Only the secrets the owner opted in with `secret allow-agents`, mode 0400 for this user.
agent_secrets=/run/secrets-agents
if plain_dir "$agent_secrets"; then
  args+=(--mount "type=bind,src=$agent_secrets,dst=$agent_secrets,readonly")
fi
# The NVIDIA CDI spec mounts only the 64-bit driver; Steam's 32-bit client needs the other half.
if [[ -e /run/opengl-driver-32 ]]; then
  args+=(--volume /run/opengl-driver-32:/run/opengl-driver-32:ro)
fi

mount_readonly "$HOME/.config/git"
# Sandboxes run the tools agents installed but never write them: a host directory on PATH that a
# sandbox could write would run its code on the host. They install through this sandbox's own
# dev-bin server, which copies only from its worktree.
dev_bin_socket_dir=
dev_bin_log=
if [[ $dev_bin == /* && $dev_bin != *:* && /$dev_bin/ != */../* ]] && plain_dir "$dev_bin" &&
  ! protected_mount "$dev_bin"; then
  mount_readonly "$dev_bin"
  mkdir -p "$runtime/agent-sandbox-dev-bin" "$runtime/agent-sandbox-dev-bin-logs"
  chmod 700 "$runtime/agent-sandbox-dev-bin" "$runtime/agent-sandbox-dev-bin-logs"
  dev_bin_socket_dir=$(mktemp -d "$runtime/agent-sandbox-dev-bin/XXXXXXXX")
  # Outside the socket directory, which the sandbox sees.
  dev_bin_log=$runtime/agent-sandbox-dev-bin-logs/${dev_bin_socket_dir##*/}.log
  args+=(
    --env "DEV_BIN=$dev_bin"
    --env DEV_BIN_SOCKET=/run/dev-bin/dev-bin.sock
    --volume "$dev_bin_socket_dir:/run/dev-bin:ro"
  )
fi
# Home Manager writes the image tag it installs here, so a session can tell it runs a stale image.
mount_readonly "$HOME/.config/agent-sandbox" /run/agent-sandbox-host
mount_readonly "$HOME/.config/last30days/.env"
if [[ -z $work ]]; then
  # The Google Flow profile signed in on the host. Writable: gflow's lease, its database and Chrome
  # all write there. Made now so a later sign-in still reaches this sandbox.
  if [[ ! -e $gflow_home && ! -L $gflow_home ]]; then
    mkdir -p "${gflow_home%/*}"
    mkdir -m 700 "$gflow_home"
  fi
  if plain_dir "$gflow_home"; then
    sandbox_mount_point "$gflow_home"
    mounts+=(--volume "$gflow_home:$gflow_home")
  else
    echo "agent-sandbox: not mounting $gflow_home: not a plain directory" >&2
  fi
fi
mount_readonly "$orca_relay/data" "$orca_data"
# Chat hands agents the files people attach or paste by their path in Orca's profile.
for dir in agent-session-attachments native-chat-pastes; do
  if [[ -d $orca_data/$dir ]]; then
    orca_mount_point "$orca_data/$dir"
    args+=(--volume "$orca_data/$dir:$orca_data/$dir:ro")
  fi
done

# Chat pins an account directory before spawning the provider. Preserve that
# identity and its writable transcripts/config.
account_variable=
case $agent in
  codex) account_variable=CODEX_HOME ;;
  claude) account_variable=CLAUDE_CONFIG_DIR ;;
esac
if [[ $agent == opencode && -n ${ORCA_OPENCODE_STARTUP_MODEL:-} ]]; then
  model=$ORCA_OPENCODE_STARTUP_MODEL
  if [[ $model != ?*/?* || $model == *[[:space:][:cntrl:]]* || ${#model} -gt 1024 ]]; then
    echo 'agent-sandbox: invalid OpenCode startup model ID' >&2
    exit 2
  fi
  args+=(--env "QWEN_OPENCODE_STARTUP_MODEL=$model")
fi
if [[ -n $account_variable && -n ${!account_variable:-} ]]; then
  account_home=${!account_variable}
  if [[ $account_home != /* || ! -d $account_home || $account_home == *:* ]] || protected_mount "$account_home"; then
    echo "agent-sandbox: invalid $account_variable directory" >&2
    exit 2
  fi
  orca_mount_point "$account_home"
  args+=(--env "$account_variable=$account_home" --volume "$account_home:$account_home")
  configure_alternate_account_instructions "$account_home"
  if [[ $PWD == "$account_home" || $PWD == "$account_home"/* ]]; then
    args+=(--workdir "$PWD")
  fi
fi

# A sandboxed Antigravity chat keeps its conversations in a slot of its own under Orca's state,
# kept for its resumes, since agy processes sharing a store run crash recovery against each other.
# Orca passes it as agy's app data dir; its sign-in and settings are copied in, and its plugins,
# MCP servers and skills are the home's.
if [[ $agent == antigravity && -n ${AGENT_SANDBOX_AGY_HOME:-} ]]; then
  agy_slot=$AGENT_SANDBOX_AGY_HOME
  agy_slots=$orca_data/agy-sessions
  orca_real=$(realpath -m -- "$orca_data")
  # No symlink below Orca's state, where the sandbox writes, may redirect the slot.
  under_orca_data() {
    [[ $(realpath -m -- "$1") == "$orca_real/${1#"$orca_data"/}" ]]
  }
  if [[ ${agy_slot%/*} != "$agy_slots" || ! ${agy_slot##*/} =~ ^[0-9a-f]{32}$ ]] ||
    ! under_orca_data "$agy_slot" || protected_mount "$agy_slot"; then
    echo 'agent-sandbox: invalid AGENT_SANDBOX_AGY_HOME directory' >&2
    exit 2
  fi
  for dir in "$agy_slots" "$agy_slot"; do
    if [[ -L $dir ]] || ! { [[ -d $dir ]] || mkdir -m 700 -- "$dir"; } || ! under_orca_data "$dir"; then
      echo "agent-sandbox: refusing Antigravity slot $dir" >&2
      exit 2
    fi
  done
  chmod 700 "$agy_slot"
  for name in antigravity-oauth-token settings.json; do
    copy_if_newer "$sandbox_home/.gemini/antigravity-cli/$name" "$agy_slot/$name" || exit 2
  done
  for name in plugin_data mcp skills; do
    mkdir -p "$sandbox_home/.gemini/antigravity-cli/$name"
    if [[ -L $agy_slot/$name || ! -e $agy_slot/$name ]]; then
      ln -sfn -- "$HOME/.gemini/antigravity-cli/$name" "$agy_slot/$name"
    fi
  done
  orca_mount_point "$agy_slot"
  args+=(--volume "$agy_slot:$agy_slot")
fi

# Inline Chat artifacts have a dedicated per-session directory under Orca state.
if [[ -n ${ORCA_CHAT_SCRATCH_DIR:-} ]]; then
  if [[ $ORCA_CHAT_SCRATCH_DIR != /* || ! -d $ORCA_CHAT_SCRATCH_DIR || $ORCA_CHAT_SCRATCH_DIR == *:* ]] ||
    protected_mount "$ORCA_CHAT_SCRATCH_DIR"; then
    echo 'agent-sandbox: invalid ORCA_CHAT_SCRATCH_DIR directory' >&2
    exit 2
  fi
  orca_mount_point "$ORCA_CHAT_SCRATCH_DIR"
  args+=(--volume "$ORCA_CHAT_SCRATCH_DIR:$ORCA_CHAT_SCRATCH_DIR")
fi

# The display draws text, icons and Hyprland's compositing the way the desktop does: its fonts and
# their rendering settings, its desktop entries and icon themes, and its Hyprland look.lua.
if [[ -f /etc/fonts/fonts.conf ]]; then
  args+=(--volume /etc/fonts:/etc/fonts:ro --env FONTCONFIG_FILE=/etc/fonts/fonts.conf)
fi
mount_readonly "$HOME/.config/fontconfig"
mount_readonly "$HOME/.local/share/fonts"
if [[ -f $HOME/.config/hypr/look.lua ]]; then
  mount_readonly "$HOME/.config/hypr" /run/host-hypr
fi
# The profiles these name aren't mounted, so their store paths stand in for them.
data_dirs=()
IFS=: read -ra host_data_dirs <<<"${XDG_DATA_DIRS:-}"
for dir in "${host_data_dirs[@]}"; do
  if dir=$(realpath -e "$dir" 2>/dev/null) && [[ $dir == /nix/store/* ]]; then
    data_dirs+=("$dir")
  fi
done
if [[ ${#data_dirs[@]} -gt 0 ]]; then
  joined=$(printf '%s:' "${data_dirs[@]}")
  args+=(--env "XDG_DATA_DIRS=${joined%:}")
fi

args+=("${mounts[@]}")

args+=(--interactive)
if [[ -t 0 && -t 1 ]]; then
  args+=(--tty)
fi

case $agent in
  claude) set -- claude --dangerously-skip-permissions "$@" ;;
  codex) set -- codex --dangerously-bypass-approvals-and-sandbox "$@" ;;
  antigravity) set -- agy --dangerously-skip-permissions "$@" ;;
  opencode) set -- opencode "$@" ;;
  grok) set -- grok --always-approve "$@" ;;
esac

# The identity's own preview ports, kept across restarts. A sandbox stopping for a restart
# can still hold them for a moment; another live one of the same identity keeps them.
preview_base=
if [[ -n ${AGENT_SANDBOX_PREVIEW_PORTS_TOOL:-} ]]; then
  preview_identity=${AGENT_SANDBOX_IDENTITY:-${AGENT_SANDBOX_NAME:-$workdir}}
  preview_base=$("$AGENT_SANDBOX_PREVIEW_PORTS_TOOL" "$preview_identity") || preview_base=
fi
preview_ports_free() {
  local port
  for ((port = preview_base; port < preview_base + 5; port++)); do
    if [[ $reserved_ports == *" $port "* ]] || (: <"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      return 1
    fi
  done
}
if [[ -n $preview_base ]]; then
  for _ in {1..12}; do
    preview_ports_free && break
    sleep 0.25
  done
fi

remove_abandoned_containers

# Serialize port selection with container creation across concurrent
# launches. A created container binds its ports only when it starts, so the
# probe also skips every port an existing container publishes.
exec 9>"$runtime/agent-sandbox-ports.lock"
cid=
cache_args=()
if [[ -z $work && $tiered_models == 1 ]]; then
  while IFS=$'\t' read -r tier store identity; do
    [[ $(stat -Lc '%d:%i' -- "$store" 2>/dev/null) == "$identity" ]] || continue
    sandbox_mount_point "$store"
    cache_args+=(
      --mount "type=bind,src=$store,dst=$store,readonly,bind-recursive=disabled"
      --env "LOCAL_MODELS_SANDBOX_${tier^^}=$identity"
    )
  done < <(local-models sandbox-stores --root "$model_root")
fi

# Prepare all mount points before starting services that contact Docker.
# The one Codex app-server every sandbox's codex-image shares; a host without the unit has none.
systemctl --user start --no-block agent-sandbox-codex-server.service 2>/dev/null || true
if ! docker image inspect "$image_ref" >/dev/null 2>&1; then
  "$AGENT_SANDBOX_IMAGE" | docker load >/dev/null
fi
egress_init
args+=("${egress_args[@]}")
if [[ -n $steam ]]; then
  steam_network=$(docker network create --driver bridge --opt com.docker.network.bridge.enable_icc=false \
    --label "agent-sandbox.steam=$sandbox_instance" "$sandbox_instance-steam")
  args+=(--network "$steam_network")
  # egress_publish registers this network's subnets with the gate.
  # shellcheck disable=SC2034
  egress_network=$steam_network
fi
"$AGENT_SANDBOX_RUNNER" --owner "$sandbox_instance" --socket "$runner_dir/runner.sock" \
  --state-dir "$data/runner/$(sha256sum <<<"$sandbox_instance" | cut -c1-16)" \
  --image "$image_ref" "${runner_roots[@]}" --passwd "$data/passwd" --group "$data/group" \
  --ports-lock "$runtime/agent-sandbox-ports.lock" "${runner_host_args[@]}" \
  --seccomp-profile "$AGENT_SANDBOX_SECCOMP" \
  --preview-address "$preview_address" "${egress_runner_args[@]}" \
  --docker-socket "$docker_socket" >"$runner_dir/runner.log" 2>&1 &
runner_pid=$!

if [[ -n $dev_bin_socket_dir ]]; then
  dev_bin_args=(--worktree "$workdir")
  for dir in "${shared[@]}" "$nix_repo"; do
    dev_bin_args+=(--visible "$dir")
  done
  for dir in "${protected_homes[@]}" "$steam_state_root"; do
    dev_bin_args+=(--deny "$dir")
  done
  "$AGENT_SANDBOX_DEV_BIN" serve --socket "$dev_bin_socket_dir/dev-bin.sock" --dir "$dev_bin" \
    --sandbox "$sandbox_instance" "${dev_bin_args[@]}" --shadow-path "$AGENT_SANDBOX_ORCA_PATH" \
    --log "$dev_bin_log" >/dev/null 2>"$dev_bin_log.stderr" &
  dev_bin_pid=$!
fi

# Sandboxes reach Orca only through this relay, which holds the desktop's token
# on the host and forwards the runtime methods agents need. The container sees
# a profile of its own at Orca's path, naming the relay's socket and no token.
# It names this sandbox to Orca from the launch's own ORCA_* variables in its environment.
orca_relay_args=(--agent "$agent" --stage-dir "$orca_relay_staged")
# Files attached with --file come only from directories the container shares with the host at the same path.
for dir in "${shared[@]}" "$nix_repo"; do
  orca_relay_args+=(--file-root "$dir")
done
# Browser downloads land in the sandbox's own directory, never one it can only read.
if [[ $workdir != "$nix_repo" && $workdir != "$nix_repo"/* && $workdir != "$HOME/.orca/bots" ]] &&
  ! protected_mount "$workdir"; then
  orca_relay_args+=(--download-root "$workdir")
fi
if [[ $workdir == "$HOME/.orca/bots"/* ]]; then
  orca_relay_args+=(--bot)
fi
"$AGENT_SANDBOX_ORCA_RELAY" --host-data "$orca_data" --data "$orca_relay/data" --container-data "$orca_data" \
  --preview-file "$orca_relay/preview-origins" "${orca_relay_args[@]}" >"$orca_relay/relay.log" 2>&1 &
orca_relay_pid=$!
for _ in {1..100}; do
  [[ -S $orca_relay/data/relay.sock ]] && break
  if ! kill -0 "$orca_relay_pid" 2>/dev/null; then
    echo "agent-sandbox: Orca relay failed" >&2
    cat "$orca_relay/relay.log" >&2
    exit 1
  fi
  sleep 0.02
done

for _ in {1..5}; do
  flock 9
  read_reserved_ports
  if ! vnc_port=$(free_port 5900) ||
    ! hyprland_vnc_port=$(free_port $((vnc_port + 1))); then
    echo "agent-sandbox: no free display ports" >&2
    exit 1
  fi
  reserved_ports+=" $vnc_port $hyprland_vnc_port "
  publish_args=(
    --publish "127.0.0.1:$vnc_port:5900"
    --publish "127.0.0.1:$hyprland_vnc_port:5901"
    --env AGENT_SANDBOX_VNC_URL="vnc://127.0.0.1:$vnc_port"
    --env 'AGENT_PREVIEW_PORTS=8080 8081 8082 8083 8084'
  )
  preview_host_port=18080
  stable_preview=
  if [[ -n $preview_base ]]; then
    if preview_ports_free; then
      stable_preview=1
      preview_host_port=$preview_base
    else
      echo "agent-sandbox: preview ports $preview_base-$((preview_base + 4)) are in use, so this launch takes others" >&2
    fi
    # A failed attempt may have lost them, so a retry searches.
    preview_base=
  fi
  preview_origins=()
  display_previews=()
  for preview_port in {8080..8084}; do
    if [[ -z $stable_preview ]] && ! preview_host_port=$(free_port "$preview_host_port" 20999); then
      echo "agent-sandbox: no free preview ports in 18080-20999" >&2
      exit 1
    fi
    publish_args+=(
      --publish "$preview_host_port:$preview_port"
      --env "AGENT_PREVIEW_URL_$preview_port=http://$preview_address:$preview_host_port"
    )
    preview_origins+=("http://$preview_address:$preview_host_port")
    display_previews+=("$preview_port http://$preview_address:$preview_host_port")
    preview_host_port=$((preview_host_port + 1))
  done
  if [[ -n $egress ]] && ! egress_publish "${publish_args[@]}"; then
    continue
  fi
  if cid=$(docker create --label "agent-sandbox.launcher=$(process_identity $$)" "${args[@]}" "${cache_args[@]}" "${publish_args[@]}" "$image_ref" "$@"); then
    break
  fi
  if ((${#cache_args[@]})); then
    echo "agent-sandbox: retrying container creation without SSD model mounts" >&2
    cache_args=()
  fi
  cid=
done
flock -u 9
if [[ -z $cid ]]; then
  echo "agent-sandbox: could not create the sandbox container" >&2
  exit 1
fi
# The relay lets Orca's browser open only this sandbox's own preview addresses.
printf '%s\n' "${preview_origins[@]}" >"$orca_relay/preview-origins"
# Orca's Open game stream takes the address from here and only the port and key from the sandbox.
printf '%s\n' "${display_previews[@]}" >"$display_state/preview-origins"

echo "agent-sandbox: VNC on 127.0.0.1:$vnc_port, nested Hyprland on 127.0.0.1:$hyprland_vnc_port" >&2
if [[ -z $display ]]; then
  echo "agent-sandbox: displays start when an agent runs sandbox-display up; launch with --display to start them now" >&2
fi

# A named sandbox is the long-lived SSH host that agent-sandbox@.service runs;
# inhibiting idle for its lifetime would keep the machine awake indefinitely.
if [[ -n ${AGENT_SANDBOX_NAME:-} ]]; then
  docker start --attach --interactive "$cid"
else
  systemd-inhibit --what=idle --who=agent-sandbox --why="agent sandbox running" \
    docker start --attach --interactive "$cid"
fi
