# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: target-sweep [--dry-run] [--days <n>]

Remove the Cargo target directories (those holding a valid CACHEDIR.TAG) of linked
worktrees of every Orca git project that have been idle for <n> days (default
14). A worktree is idle when, for that long, Orca shows no activity in it and
none of its agents has been updated, it has no live terminal, agent or process,
its git index hasn't changed, and nothing in the target directory was built.
Main checkouts and bot homes are never touched, nor any worktree Orca doesn't
list, and nothing is removed when Orca can't be read in full. Git is never
run: worktrees are read from their files, and only those whose .git file
leads back to the repository are swept. Orca is retried
for TARGET_SWEEP_ORCA_WAIT seconds (default 300) before giving up with exit
status 75. Prints what it frees and records every run's outcome, failures
included, in $XDG_STATE_HOME/target-sweep/last, and the last successful run in
last-ok there. Files in worktrees and the repository's worktree admin
directories are read only TARGET_SWEEP_READ_TIMEOUT seconds (default 5) and
4096 bytes at a time, since sandboxed agents can write them.

A target directory whose CACHEDIR.TAG is committed is swept like any other once
the worktree is idle, and the index time the idle test reads can be set back by
an agent in that worktree's own sandbox.
USAGE
}

dry_run='' days=14
while (($#)); do
  case $1 in
    --dry-run) dry_run=1 ;;
    --days)
      (($# >= 2)) && [[ $2 =~ ^[0-9]+$ ]] || {
        usage >&2
        exit 2
      }
      days=$2
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
  shift
done

orca=${ORCA_CLI_COMMAND:-orca-ide}
state_dir=${XDG_STATE_HOME:-$HOME/.local/state}/target-sweep
proc=${TARGET_SWEEP_PROC:-/proc}
orca_wait=${TARGET_SWEEP_ORCA_WAIT:-300}
orca_retry=${TARGET_SWEEP_ORCA_RETRY:-15}
read_timeout=${TARGET_SWEEP_READ_TIMEOUT:-5}
cutoff=$(($(date +%s) - days * 86400))

recorded=''
record() {
  local status=$1 message=$2 line
  recorded=1
  [[ -z $dry_run ]] || return 0
  line="$(date '+%F %T') $status $message"
  mkdir -p "$state_dir"
  echo "$line" >"$state_dir/last.tmp"
  mv -f "$state_dir/last.tmp" "$state_dir/last"
  if [[ $status == ok ]]; then
    echo "$line" >"$state_dir/last-ok.tmp"
    mv -f "$state_dir/last-ok.tmp" "$state_dir/last-ok"
  fi
}
fail() {
  local code=$1 message=$2
  echo "target-sweep: $message" >&2
  record failed "$message"
  exit "$code"
}
on_exit() {
  local status=$?
  ((status != 0)) && [[ -z $recorded ]] || return 0
  record failed "exited with status $status"
}
trap on_exit EXIT

read_orca() {
  repos=$(timeout 60 "$orca" repo list --json 2>/dev/null) &&
    jq -e '.ok != false' <<<"$repos" >/dev/null 2>&1 &&
    ps=$(timeout 120 "$orca" worktree ps --json --limit 1000 2>/dev/null) &&
    jq -e '.ok != false' <<<"$ps" >/dev/null 2>&1
}

deadline=$((SECONDS + orca_wait))
until read_orca; do
  if ((SECONDS + orca_retry > deadline)); then
    fail 75 "cannot read Orca after ${orca_wait} s; nothing removed"
  fi
  sleep "$orca_retry"
done
if [[ $(jq -r '.result.truncated // false' <<<"$ps") != false ]]; then
  fail 1 'orca worktree ps was truncated; nothing removed'
fi
if ! jq -e '
  def time: type == "number" or type == "null";
  .result.worktrees | type == "array" and all(.[];
    type == "object" and (.path | type == "string") and (.lastActivityAt | time)
    and (.agents // [] | type == "array" and all(.[]; type == "object" and (.updatedAt | time))))' \
  <<<"$ps" >/dev/null 2>&1; then
  fail 1 'orca worktree ps reply is malformed; nothing removed'
fi

# The first line of a file an agent can write, bounded in time and size: it
# could be a FIFO, or one huge line.
first_line() {
  timeout "$read_timeout" head -c 4096 -- "$1" 2>/dev/null | head -n 1
}

# The working directories of every process this user can see, so a worktree
# with something running in it is never swept, whatever Orca says.
cwds() {
  local p
  for p in "$proc"/[0-9]*; do readlink -- "$p/cwd" 2>/dev/null || true; done
}
process_in() {
  local wt=$1 cwd
  while IFS= read -r cwd; do
    [[ $cwd == "$wt" || $cwd == "$wt"/* ]] && return 0
  done < <(cwds)
  return 1
}
if ! readlink -- "$proc/self/cwd" >/dev/null 2>&1 || [[ -z $(cwds) ]]; then
  fail 75 'cannot read the working directories of processes; nothing removed'
fi

# Prints why the worktree is active, or nothing when it is idle. A worktree
# Orca doesn't list is treated as active: its activity can't be established.
# An agent's state alone doesn't count: an interrupted or unreleased agent
# keeps a state other than done long after anything ran there.
#
# Git never runs here: worktrees are writable by sandboxed agents, and a
# gitdir or config they plant could make git run a program on the host. The
# worktree is read from plain files instead, and only when its .git file leads
# back to its admin directory in the repository.
active_reason() {
  local wt=$1 admin=$2 out line gitdir
  out=$(jq -r --arg p "$wt" --argjson cutoff "$cutoff" '
    [.result.worktrees[] | select(.path == $p)][0]
    | if . == null then "not listed by Orca"
      elif .isMainWorktree or .botHome then "main checkout or bot home"
      elif (.liveTerminalCount // 0) > 0 or .terminalVerdict == "live" then "live terminal"
      elif .terminalVerdict == "unverifiable" then "terminals unverifiable"
      elif any(.agents[]?; .hasLivePty == true) then "live agent"
      elif any(.agents[]?; .state != "done" and .updatedAt == null) then "agent with unknown activity"
      elif any(.agents[]?; ((.updatedAt // 0) / 1000) >= $cutoff) then "recent agent activity"
      elif ((.lastActivityAt // 0) / 1000) >= $cutoff then "Orca activity"
      else empty end' <<<"$ps") || {
    echo 'cannot read Orca row'
    return
  }
  if [[ -n $out ]]; then
    echo "$out"
    return
  fi
  if [[ $(realpath -e -- "$wt" 2>/dev/null) != "$wt" ]]; then
    echo 'path does not resolve to itself'
    return
  fi
  if process_in "$wt"; then
    echo 'live process'
    return
  fi
  if [[ -L $wt/.git || ! -f $wt/.git ]]; then
    echo '.git is not a plain file'
    return
  fi
  line=$(first_line "$wt/.git") || line=''
  gitdir=${line#gitdir: }
  if [[ $line != "gitdir: "* || -z $gitdir ]]; then
    echo '.git names no gitdir'
    return
  fi
  [[ $gitdir == /* ]] || gitdir=$wt/$gitdir
  if [[ $(realpath -e -- "$gitdir" 2>/dev/null) != "$(realpath -e -- "$admin")" ]]; then
    echo '.git does not lead back to the repository'
    return
  fi
  # The index changes with every git operation in the worktree, including one
  # that tracks files under target/, so an old index also means nothing there
  # was added recently.
  if [[ -e $admin/index ]] && (($(stat -c %Y "$admin/index") >= cutoff)); then
    echo 'recent git activity'
  fi
  return 0
}

repo_paths=$(jq -r '.result.repos[] | select(.kind == "git") | .path' <<<"$repos")
total=0 count=0 errors=0
lines=()
while IFS=$'\t' read -r repo; do
  [[ -d $repo && -d $repo/.git && ! -L $repo/.git ]] || continue
  for admin in "$repo"/.git/worktrees/*/; do
    admin=${admin%/}
    [[ -d $admin && ! -L $admin && -f $admin/gitdir ]] || continue
    wt=$(first_line "$admin/gitdir") || continue
    [[ $wt == /*/.git ]] || continue
    wt=${wt%/.git}
    [[ -d $wt && $wt != "$repo" ]] || continue
    reason=$(active_reason "$wt" "$admin")
    [[ -z $reason ]] || continue
    while IFS= read -r -d '' tag; do
      target=${tag%/CACHEDIR.TAG}
      [[ $(timeout "$read_timeout" head -c 43 -- "$tag" 2>/dev/null) == 'Signature: 8a477f597d28d172789f06886806bc55' ]] || continue
      # Cargo rewrites existing files in place, which leaves their directories' mtimes alone.
      if [[ -n $(find "$target" -newermt "@$cutoff" -print -quit) ]]; then
        continue
      fi
      size=$(du -sb -- "$target" | cut -f1)
      if [[ -z $dry_run ]]; then
        if process_in "$wt"; then
          continue
        fi
        # A process in the worktree can swap a directory for a symlink at any
        # time, so remove through the resolved parent, checked to be inside.
        (
          cd -P -- "${target%/target}" &&
            here=$(pwd -P) &&
            [[ $here == "$wt" || $here == "$wt"/* ]] &&
            rm -rf --one-file-system -- target
        ) || {
          echo "target-sweep: cannot remove $target" >&2
          errors=$((errors + 1))
          continue
        }
      fi
      total=$((total + size))
      count=$((count + 1))
      lines+=("$(numfmt --to=iec --suffix=B "$size") $target")
    done < <(find "$wt" -maxdepth 4 \( -name .git -o -name node_modules -o -name .tmp \) -prune -o \
      -type f -name CACHEDIR.TAG -path '*/target/CACHEDIR.TAG' -print0 2>/dev/null)
  done
done <<<"$repo_paths"

verb=freed
[[ -z $dry_run ]] || verb='would free'
summary="$verb $(numfmt --to=iec --suffix=B "$total") from $count target dir(s) idle ${days}+ days"
((${#lines[@]} == 0)) || printf '%s\n' "${lines[@]}"
echo "$(date '+%F %T') $summary"
if ((errors)); then
  fail 1 "$summary, but $errors could not be removed"
fi
record ok "$summary"
