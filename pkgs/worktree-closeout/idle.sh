# shellcheck shell=bash
require_idle() {
  local id=$1 identity=$2 page summary known=false next='' collection number matched
  local -a args

  # Keep the caller's Orca identity. Require the receipt to confirm all Runs,
  # since a worktree can have workers on more than one item.
  for ((number = 0; number < 100; number++)); do
    args=(orchestration worker-list --full --limit 100 --environment local)
    [[ -z $next ]] || args+=(--cursor "$next")
    page=$(orca-json "${args[@]}") || die "cannot check worker ownership for $id"
    summary=$(jq -er --arg id "$id" '
      def settled:
        (.dispatchStatus | IN("completed", "failed", "circuit_broken")) and
        (.workerState | IN("succeeded", "failed", "stopped", "abandoned")) and
        .terminalState == "released";
      def matches: .resource.worktreeId == $id or .projection.workspace.id == $id;
      def unplaced: .resource.worktreeId == null and .projection.workspace.id == null;
      .result
      | select(.scope.source == "all" and (.workers | type) == "array" and
               (.partialHostErrors // [] | length) == 0)
      | if any(.workers[]; (matches or unplaced) and (settled | not)) then
          error("active worker or unresolved worker ownership")
        else . end
      | (.workers | any(.[]; matches)) as $match
      | [$match, (if .page.hasMore == false then "-"
                     elif .page.hasMore == true and (.page.nextCursor | type) == "string"
                       and (.page.nextCursor | length) > 0 then .page.nextCursor
                     else error("incomplete worker inventory") end)]
      | @tsv
    ' <<<"$page") || die "cannot prove worker ownership is idle for $id"
    IFS=$'\t' read -r matched next <<<"$summary"
    if [[ $matched == true ]]; then known=true; fi
    [[ $next != - ]] || break
  done
  [[ $next == - && $known == true ]] || die "incomplete worker ownership evidence for $id"

  for collection in terminals agents; do
    case $collection in
      terminals) args=(terminal list --limit 1) ;;
      agents) args=(agent list) ;;
    esac
    orca-json "${args[@]}" --worktree "$identity" --environment local |
      jq -e --arg key "$collection" '
        .ok == true and .result.truncated == false and
        (.result.hostScope.hostIds | index("local")) != null and
        (.result.hostScope.omittedHostIds | type == "array" and index("local") == null) and
        (.result[$key] | type == "array" and length == 0)
      ' >/dev/null || die "active or unverifiable $collection for $id"
  done
}
