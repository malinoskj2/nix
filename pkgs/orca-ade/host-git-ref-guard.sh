# shellcheck shell=bash
if [[ ${1:-} != prepared ]]; then
  cat >/dev/null
  exit 0
fi
status=0
while read -r _ _ ref; do
  case $ref in
    refs/heads/*/* | refs/remotes/* | refs/tags/* | refs/bisect/* | refs/rewritten/* | refs/worktree/*) ;;
    # Orca's own checkpoints and rebase and review refs, and the wrapper's pull refs.
    refs/orca/* | refs/orca-host-git/*) ;;
    # HEAD and the other pseudorefs belong to the worktree.
    *[!A-Z_]* | '')
      echo "orca-host-git: refusing to change $ref from a sandbox's worktree" >&2
      status=1
      ;;
  esac
done
exit "$status"
