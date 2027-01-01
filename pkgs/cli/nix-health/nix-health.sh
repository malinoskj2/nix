# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: nix-health [--precheck | --persistence]

Check home's health: failed system and user units, user persistence, free disk
on /, /home, /mnt/scratch and the model stores, Orca workers stuck or stopped without
worker_done, Orca workspaces with no activity for 3 days, and dirty or
off-branch main checkouts (main-checkout-report), and a target-sweep whose last
run failed or that hasn't run for 8 days. Prints only problems,
then the disk, sccache and last target-sweep numbers, then HEALTHY or
UNHEALTHY <sections with problems> as the last line. Exits 0 when healthy, 1
when not.

  --precheck  for an Orca automation precheck: print nothing, exit 0 when there
              is something to report (or the check itself failed), 1 when healthy
  --persistence  only report unmanaged user units, autostart entries and
                 unexpected executables and ELF files in ~/.local/share/nix

Environment: NIX_HEALTH_MIN_FREE_GIB (default 50), NIX_HEALTH_MAX_USE_PCT
(default 90), NIX_HEALTH_STALE_DAYS (default 3), NIX_HEALTH_STUCK_HOURS
(default 24), NIX_HEALTH_SWEEP_DAYS (default 8), NIX_HEALTH_LONG_LIVED
(workspace names never reported as stale).
USAGE
}

case ${1:-} in
  '' | --persistence) ;;
  --precheck)
    # A crashed check is something to report too, never a silent skip.
    status=0
    "${BASH_SOURCE[0]}" >/dev/null 2>&1 || status=$?
    ((status != 0)) || exit 1
    exit 0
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

orca=${ORCA_CLI_COMMAND:-orca-ide}
min_free_gib=${NIX_HEALTH_MIN_FREE_GIB:-50}
max_use_pct=${NIX_HEALTH_MAX_USE_PCT:-90}
stale_days=${NIX_HEALTH_STALE_DAYS:-3}
stuck_hours=${NIX_HEALTH_STUCK_HOURS:-24}
long_lived=${NIX_HEALTH_LONG_LIVED:-}
model_root=${MODEL_ROOT:-$HOME/.local/share/models}
model_stores=${NIX_HEALTH_MODEL_STORES:-$HOME/.local/share/model-stores/install}
sweep_days=${NIX_HEALTH_SWEEP_DAYS:-8}
sweep_dir=${XDG_STATE_HOME:-$HOME/.local/state}/target-sweep

problems=0
section() {
  local title=$1 body=$2
  [[ -n $body ]] || return 0
  printf '## %s\n%s\n\n' "$title" "$body"
  problems=$((problems + 1))
}

units() {
  if ! command -v systemctl >/dev/null; then
    echo 'cannot check: systemctl is missing'
    return
  fi
  local scope
  for scope in system user; do
    local args=(--failed --no-legend --plain)
    [[ $scope == user ]] && args+=(--user)
    local out
    if ! out=$(systemctl "${args[@]}" 2>&1); then
      echo "cannot list failed $scope units: ${out%%$'\n'*}"
      continue
    fi
    awk -v s="$scope" 'NF {print s ": " $1}' <<<"$out"
  done
}

persistence() {
  local dir path target magic nix_data=$HOME/.local/share/nix
  local LC_ALL=C
  for dir in "$HOME/.config/systemd/user" "$HOME/.local/share/systemd/user" "$HOME/.config/autostart" "$nix_data"; do
    [[ -e $dir || -L $dir ]] || continue
    find -P "$dir" \( -type f -o -type l \) -print0 2>/dev/null |
      while IFS= read -r -d '' path; do
        if target=$(realpath -e -- "$path" 2>/dev/null) && [[ $target == /nix/store/* ]]; then
          continue
        fi
        if [[ $dir == "$nix_data" && ! -x $path && ${path##*/} != nix-update && ${path##*/} != ligolo* ]]; then
          [[ -f $path && ! -L $path ]] || continue
          # Only inspect ELF magic. A raced symlink or FIFO must not redirect or stall the scan.
          if ! magic=$(dd if="$path" iflag=nofollow,nonblock bs=4 count=1 2>/dev/null | od -An -tx1); then
            printf 'cannot read %q\n' "$path"
            continue
          fi
          [[ $magic == ' 7f 45 4c 46' ]] || continue
        fi
        printf '%q\n' "$path"
      done || printf 'cannot scan %q\n' "$dir"
  done
}

disks() {
  local path
  for path in / /home /mnt/scratch "$model_root" "$model_stores"; do
    if [[ ! -d $path ]]; then
      echo "$path: missing"
      continue
    fi
    # shellcheck disable=SC2034
    read -r _ size used avail pct _ < <(df -P -B1G "$path" | tail -n 1)
    pct=${pct%\%}
    if ((avail < min_free_gib || pct > max_use_pct)); then
      echo "$path: ${avail} GiB free of ${size} GiB (${pct}% used)"
    fi
  done
}

workers() {
  local state cursor page now
  now=$(date +%s)
  local rows=()
  for state in active reclaimable retained release_pending release_unknown; do
    cursor=''
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      local args=(orchestration worker-list --terminal-state "$state" --limit 100 --json --full)
      [[ -n $cursor ]] && args+=(--cursor "$cursor")
      if ! page=$("$orca" "${args[@]}" 2>/dev/null) || [[ $(jq -r .ok <<<"$page") != true ]]; then
        echo "cannot list $state workers"
        break
      fi
      rows+=("$(jq -c '.result.workers[]' <<<"$page")")
      cursor=$(jq -r '.result.nextCursor // empty' <<<"$page")
      [[ -n $cursor ]] || break
    done
  done
  local all
  all=$(printf '%s\n' "${rows[@]}" | jq -sc 'map(select(. != null)) | unique_by(.dispatchId)')
  local workspace label problem
  jq --raw-output0 '.[] | .projection as $p
    | ($p.workspace.id // "" | sub("^[^:]+::"; "")) as $where
    | (if $p.outcome == "in_progress" and $p.liveness.verdict != "live" then
        "stopped (\($p.liveness.verdict)) without worker_done"
      elif $p.outcome == "failed" and (($p.attention.categories // []) | index("interruption")) then
        "interrupted without worker_done, terminal \(.terminalState)"
      elif $p.outcome == "in_progress" and ($p.stage.activity // "") != "working" then
        "live but \($p.stage.activity // "idle") without worker_done"
      else empty end) as $problem
    | (if $p.host.kind == "local" and $p.liveness.verdict == "exited" then $where else "" end),
      "\(.dispatchId) \(.taskId) in \($where)", $problem' <<<"$all" |
    while IFS= read -r -d '' workspace && IFS= read -r -d '' label && IFS= read -r -d '' problem; do
      if [[ $workspace == /* && -x ${workspace%/*} && ! -e $workspace && ! -L $workspace ]]; then
        problem='workspace gone, safe to release'
      fi
      printf '%s: %s\n' "$label" "$problem"
    done
  # Long-running live workers: their task's age, read from its Run.
  local run task created
  while read -r run task where; do
    created=$("$orca" orchestration task-list --run "$run" --json 2>/dev/null |
      jq -r --arg t "$task" '.result.tasks[]? | select(.id == $t) | .created_at // empty')
    [[ -n $created ]] || continue
    created=$(date -d "${created/ /T}Z" +%s 2>/dev/null) || continue
    if ((now - created > stuck_hours * 3600)); then
      echo "$task in $where: still in progress after $(((now - created) / 3600)) h"
    fi
  done < <(jq -r '.[] | .projection as $p
    | select($p.outcome == "in_progress" and $p.liveness.verdict == "live" and $p.stage.activity == "working")
    | "\(.runId) \(.taskId) \($p.workspace.id // "" | split("::") | last)"' <<<"$all")
}

stale() {
  local ps
  if ! ps=$("$orca" worktree ps --json --limit 1000 2>/dev/null); then
    echo 'cannot run orca worktree ps'
    return
  fi
  jq -r --argjson days "$stale_days" --arg keep "$long_lived" '
    ($keep | split(" ") | map(select(. != ""))) as $keep
    | (now * 1000 - $days * 86400000) as $cutoff
    | .result.worktrees[]
    | select((.isMainWorktree | not) and (.botHome | not) and (.isArchived | not) and (.isPinned | not))
    | select((.displayName as $n | $keep | index($n)) | not)
    | select((.lastActivityAt // .createdAt // 0) < $cutoff)
    | "\(.repo)/\(.displayName): no activity since \((.lastActivityAt // .createdAt) / 1000 | strflocaltime("%F"))"' <<<"$ps"
}

disk_numbers() {
  local path dir size
  for path in / /home /mnt/scratch "$model_root" "$model_stores"; do
    [[ -d $path ]] || continue
    df -P -B1G "$path" | awk -v p="$path" 'NR == 2 {printf "%s: %s GiB free of %s GiB (%s used)\n", p, $4, $2, $5}'
  done
  for dir in "$HOME/.cache/sccache" "${XDG_DATA_HOME:-$HOME/.local/share}/agent-sandbox/home/.cache/sccache"; do
    [[ -d $dir ]] || continue
    size=$(timeout 120 du -sh -- "$dir" 2>/dev/null | cut -f1) || size=unknown
    echo "sccache $dir: $size"
  done
  if [[ -r $sweep_dir/last ]]; then
    echo "last target-sweep: $(<"$sweep_dir/last")"
  else
    echo 'last target-sweep: never'
  fi
}

# The sweep records every run as "<date> <time> ok|failed <message>"; older
# releases wrote "<date> <time> freed ..." for successes only.
sweep() {
  local day time status message when
  [[ -r $sweep_dir/last ]] || return 0
  day='' time='' status='' message=''
  read -r day time status message <"$sweep_dir/last" || true
  if ! [[ $day =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && $time =~ ^[0-9]{2}:[0-9]{2}:[0-9]{2}$ ]] ||
    ! when=$(date -d "$day $time" +%s 2>/dev/null); then
    echo "last run failed: $sweep_dir/last is empty or unreadable"
    return
  fi
  if [[ $status == failed ]]; then
    echo "last run $day $time failed: $message"
    if [[ -r $sweep_dir/last-ok ]]; then
      echo "last successful run: $(cut -d ' ' -f 1,2 "$sweep_dir/last-ok")"
    else
      echo 'last successful run: none recorded'
    fi
  elif (($(date +%s) - when > sweep_days * 86400)); then
    echo "no run since $day $time"
  fi
}

checkouts() {
  local out status=0
  out=$(main-checkout-report 2>&1) || status=$?
  case $status in
    0) ;;
    1) printf '%s\n' "$out" ;;
    *) echo "main-checkout-report failed: ${out%%$'\n'*}" ;;
  esac
}

section 'Unmanaged user persistence' "$(persistence)"
if [[ ${1:-} != --persistence ]]; then
  section 'Failed units' "$(units)"
  section 'Low disk' "$(disks)"
  section 'Orca workers' "$(workers)"
  section "No activity for $stale_days days" "$(stale)"
  section 'Main checkouts' "$(checkouts)"
  section 'Target sweep' "$(sweep)"

  printf '## Disk\n%s\n\n' "$(disk_numbers)"
fi
if ((problems)); then
  echo "UNHEALTHY $problems"
  exit 1
fi
echo HEALTHY
