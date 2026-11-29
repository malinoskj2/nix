# shellcheck shell=bash
if (($# != 1)) || [[ ! $1 =~ ^[1-9][0-9]*$ ]]; then
  echo 'Usage: item-close ITEM_NUMBER' >&2
  exit 2
fi

item=$1
details=$(orca-json bot item show "$item")
workers=$(jq -er '
  .result.item.links | if type == "array" then . else error("missing item links") end
  | map(select(.kind == "dispatch" and .neverStarted != true))
  | map([(.latest // .ref), .state, .ref] | @tsv) | unique | join("\n")
' <<<"$details")
if ! jq -e '.result.item.status == "done"' <<<"$details" >/dev/null; then
  orca-json bot item 'done' "$item" | jq -e '.ok == true' >/dev/null
fi
echo "Item $item marked done"

declare -A seen=()
pending=0
close_dispatch() {
  local dispatch=$1 info id
  if ! info=$(orca-json orchestration worker-show --dispatch "$dispatch" --full) ||
    ! id=$(jq -er '.result.worker.worktreeId | select(type == "string" and length > 0)' <<<"$info"); then
    echo "Left open: $dispatch (could not resolve its worktree)" >&2
    pending=1
    return
  fi
  [[ -z ${seen[$id]:-} ]] || return 0
  seen[$id]=1
  if ! worktree-closeout "id:$id"; then
    echo "Left open: $id" >&2
    pending=1
  fi
}

while IFS=$'\t' read -r latest state original; do
  [[ -n $latest ]] || continue
  case $state in
    completed | failed | stopped)
      close_dispatch "$latest"
      if [[ $latest != "$original" ]]; then close_dispatch "$original"; fi
      ;;
    *)
      echo "Left open: $latest (worker state $state)" >&2
      pending=1
      ;;
  esac
done <<<"$workers"
exit "$pending"
