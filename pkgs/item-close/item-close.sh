# shellcheck shell=bash
if (($# != 1)) || [[ ! $1 =~ ^[1-9][0-9]*$ ]]; then
  echo 'Usage: item-close ITEM_NUMBER' >&2
  exit 2
fi

item=$1
details=$(orca-json bot item show "$item" --environment local)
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
if ! jq -e '.result.item.status == "done"' <<<"$details" >/dev/null; then
  orca-json bot item 'done' "$item" --environment local | jq -e '.ok == true' >/dev/null
fi
echo "Item $item marked done"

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
