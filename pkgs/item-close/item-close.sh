# shellcheck shell=bash
dry=()
if [[ ${1:-} == --dry-run ]]; then
  dry=(--dry-run)
  shift
fi
if [[ ! ${1:-} =~ ^[1-9][0-9]*$ ]] ||
  { (($# != 1)) && ! [[ $# == 6 && $2 == --landed && $3 =~ ^ctx_[A-Za-z0-9_-]+$ &&
    $4 =~ ^(repo|nix)-land$ && $5 =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ && $6 =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; }; then
  echo 'Usage: item-close [--dry-run] ITEM_NUMBER [--landed DISPATCH repo-land|nix-land EXPECT_SHA LANDED_SHA]' >&2
  exit 2
fi

item=$1
details=$(orca-json bot item show "$item" --environment local)
jq -e '.ok == true and (.result.item.status | type == "string")' <<<"$details" >/dev/null
if ((${#dry[@]})); then
  echo "Preview only. Item $item unchanged"
else
  if ! jq -e '.result.item.status == "done"' <<<"$details" >/dev/null; then
    orca-json bot item 'done' "$item" --environment local | jq -e '.ok == true' >/dev/null
  fi
  echo "Item $item marked done"
fi

if (($# == 6)); then
  umask 077
  if ((${#dry[@]} == 0)); then
    state=${XDG_STATE_HOME:-$HOME/.local/state}/item-close
    mkdir -p -- "$state"
    receipt=$(mktemp -d -- "$state/$item-$3.XXXXXXXX")
    echo "Closeout record: $receipt"
    exec > >(tee "$receipt/log") 2>&1
    trap 'echo "$?" >"$receipt/status"' EXIT
  fi
  echo "Item $item, dispatch $3, $4 reviewed $5 landed $6"
  id=$(orca-json orchestration worker-show --dispatch "$3" --full --environment local | jq -er --arg dispatch "$3" '
    select(.ok == true and .result.server == null and .result.worker.dispatchId == $dispatch)
    | .result.worker.worktreeId | select(type == "string" and length > 0)
  ') || {
    echo "Left open: cannot identify worker $3" >&2
    exit 1
  }
  if ! info=$(orca-json worktree show --worktree "id:$id" --environment local); then
    path=${id#*::}
    if [[ $path == /* && -x ${path%/*} && ! -e $path && ! -L $path ]] &&
      jq -e --arg selector "id:$id" '
        .ok == false and .error.code == "selector_not_found" and .error.data.selector == $selector
      ' <<<"$info" >/dev/null; then
      echo "Already absent: $id"
      exit 0
    fi
    echo "Left open: cannot verify $id" >&2
    exit 1
  fi
  identity=$(jq -er --arg id "$id" '
    select(.ok == true and .result.worktree.id == $id)
    | .result.worktree.address.worktree | select(startswith("identity:"))
  ' <<<"$info") || {
    echo "Left open: cannot pin $id" >&2
    exit 1
  }
  echo "Worktree $id ($identity)"
  args=(--landed "$item" "$3" "$4" "$5" "$6" "$identity")
  status=0
  worktree-closeout "${dry[@]}" "${args[@]}" || status=$?
  if ((status != 75 || ${#dry[@]})); then exit "$status"; fi

  # Inherit the original coordinator's binding. A new bot chat can't attest to this Run.
  retry=(bash "$ITEM_CLOSE_RETRY" "$receipt" "${args[@]}")
  if command -v agent-job >/dev/null; then
    agent-job start "$receipt/retry.log" -- "${retry[@]}"
  else
    setsid -f "${retry[@]}" </dev/null >"$receipt/retry.log" 2>&1
  fi
  trap - EXIT
  echo "Automatic release pending. Retry scheduled. See $receipt/retry.log and $receipt/status"
  exit 0
fi
workers=$(jq -er '
  .result.item.links | if type == "array" then . else error("missing item links") end
  | map(select(.kind == "dispatch" and .neverStarted != true))
  | map(
      if .latest != null and .latest != .ref then
        [[.latest, .state], [.ref, "superseded"]]
      else [[.ref, .state]] end
    ) | add // []
  | map(@tsv) | unique | join("\n")
' <<<"$details")
declare -A worktrees=()
pending=0
while IFS=$'\t' read -r dispatch state; do
  [[ -n $dispatch ]] || continue
  if ! info=$(orca-json orchestration worker-show --dispatch "$dispatch" --full --environment local) ||
    ! id=$(jq -er '
      select(.ok == true and .result.server == null)
      | .result.worker.worktreeId | select(type == "string" and length > 0)
    ' <<<"$info"); then
    echo "Left open: $dispatch (could not verify its worktree)" >&2
    pending=1
    continue
  fi
  case $state in
    completed | failed | stopped | superseded)
      worktrees[$id]=${worktrees[$id]:-settled}
      ;;
    *) worktrees[$id]=active ;;
  esac
done <<<"$workers"

for id in "${!worktrees[@]}"; do
  selector=id:$id
  if ! info=$(orca-json worktree show --worktree "$selector" --environment local 2>/dev/null); then
    # A vanished Orca selector alone is not proof that the checkout is gone.
    path=${id#*::}
    if [[ $path == /* && ! -e $path && ! -L $path ]] &&
      jq -e --arg selector "$selector" '
        .ok == false and .error.code == "selector_not_found" and .error.data.selector == $selector
      ' <<<"$info" >/dev/null; then
      continue
    fi
    echo "Left open: $id (could not verify worktree presence)" >&2
    pending=1
    continue
  fi
  if ! jq -e --arg id "$id" '.ok == true and .result.worktree.id == $id' <<<"$info" >/dev/null; then
    echo "Left open: $id (could not verify worktree identity)" >&2
    pending=1
    continue
  fi
  if [[ ${worktrees[$id]} == active ]]; then
    printf 'Left open: %s (active or unknown linked worker)\n' "$selector"
  else
    printf 'Explicit closeout candidate: %s\n' "$selector"
  fi
done
exit "$pending"
