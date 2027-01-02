# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: main-checkout-report

List every visible Orca git project's main checkout (orca repo list) that has
uncommitted or untracked changes or isn't on its default branch, with what
last touched it: the newest reflog entry, the newest changed file, and the
latest Orca agent seen in that checkout. Changes nothing. Prints nothing and
exits 0 when every checkout is clean; exits 1 when it lists any, 2 when it
can't read Orca's projects.
USAGE
}

case ${1:-} in
  -h | --help)
    usage
    exit 0
    ;;
esac
if (($#)); then
  echo "main-checkout-report: takes no arguments, got '$1'; see main-checkout-report --help" >&2
  exit 2
fi

orca=${ORCA_CLI_COMMAND:-orca-ide}

repos=$("$orca" repo list --json 2>/dev/null | jq -er '
  .result.repos | select(type == "array") |
  map(select(.kind == "git" and .hiddenAt == null) | [.id, .displayName, .path, (.worktreeBaseRef // "")] | @tsv) |
  join("\n")') || {
  echo 'main-checkout-report: orca repo list failed' >&2
  exit 2
}
[[ -n $repos ]] || exit 0
agents=$("$orca" agent list --json 2>/dev/null || echo '{}')

default_branch() {
  local path=$1 base=$2 ref
  if [[ -n $base ]]; then
    base=${base#refs/heads/}
    base=${base#refs/remotes/}
    base=${base#origin/}
    echo "$base"
    return
  fi
  if ref=$(safe-git --main "$path" -C "$path" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null); then
    echo "${ref#origin/}"
    return
  fi
  for ref in main master; do
    if safe-git --main "$path" -C "$path" show-ref --verify --quiet "refs/heads/$ref"; then
      echo "$ref"
      return
    fi
  done
}

found=0
while IFS=$'\t' read -r id name path base; do
  if [[ ! -d $path ]]; then
    printf '%s (%s): checkout missing\n' "$name" "$path"
    found=1
    continue
  fi
  # Sandboxes write these checkouts, so git never runs there with their own config.
  if ! refusal=$(safe-git --main "$path" --main-of "$path" 2>&1 >/dev/null); then
    printf '%s (%s): not inspected: %s\n' "$name" "$path" "${refusal#safe-git: }"
    found=1
    continue
  fi
  if ! changes=$(safe-git --main "$path" --respect-filemode -C "$path" status --porcelain --ignore-submodules=all); then
    printf '%s (%s): not inspected: git status failed\n' "$name" "$path"
    found=1
    continue
  fi
  want=$(default_branch "$path" "$base")
  if ! have=$(safe-git --main "$path" -C "$path" symbolic-ref --quiet --short HEAD); then
    if ! commit=$(safe-git --main "$path" -C "$path" rev-parse --short HEAD); then
      printf '%s (%s): not inspected: cannot read HEAD\n' "$name" "$path"
      found=1
      continue
    fi
    have="detached at $commit"
  fi
  problems=()
  if [[ -n $want && $have != "$want" ]]; then
    problems+=("on $have, not $want")
  fi
  if [[ -n $changes ]]; then
    tracked=$(grep -vc '^??' <<<"$changes" || true)
    untracked=$(grep -c '^??' <<<"$changes" || true)
    problems+=("$tracked changed, $untracked untracked")
  fi
  ((${#problems[@]})) || continue
  found=1
  summary=${problems[0]}
  for problem in "${problems[@]:1}"; do summary+="; $problem"; done
  printf '%s (%s): %s\n' "$name" "$path" "$summary"

  if ! reflog=$(safe-git --main "$path" -C "$path" reflog -1 --date=iso --format='%gd %gs' HEAD 2>/dev/null | sed 's/^HEAD@{\([^}]*\)}/\1/'); then
    printf '  last git action: reflog unavailable\n'
  elif [[ -n $reflog ]]; then
    printf '  last git action: %s\n' "$reflog"
  fi
  if [[ -n $changes ]]; then
    # Drain sort even after the first line. An early reader exit can SIGPIPE sort under pipefail.
    if ! newest=$(cut -c4- <<<"$changes" | sed 's/.* -> //; s/^"//; s/"$//' | while read -r file; do
      if [[ -e $path/$file ]]; then
        stat -c '%Y %n' -- "$path/$file" || exit 1
      fi
    done | sort -rn | sed -n '1p'); then
      printf '  newest change: lookup failed\n'
    elif [[ -n $newest ]]; then
      printf '  newest change: %s at %s\n' "${newest#* "$path"/}" "$(date -d "@${newest%% *}" '+%F %T')"
    fi
  fi
  if ! agent=$(jq -r --arg wt "$id::$path" '
    [.result.agents[]? | select(.worktreeId == $wt)] | max_by(.updatedAt) // empty
    | "\(.agent) \(.kind) \(.orcaSessionId) (\(.state), \(.updatedAt / 1000 | strflocaltime("%F %T")))"' <<<"$agents" 2>/dev/null); then
    printf '  last Orca agent there: lookup failed\n'
  elif [[ -n $agent ]]; then
    printf '  last Orca agent there: %s\n' "$agent"
  fi
done <<<"$repos"

exit "$found"
