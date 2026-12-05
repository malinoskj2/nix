# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: repo-land [options] <repo> <ref> --expect <reviewed-sha> [--test "<cmd>"]

Land the reviewed commits of <ref> on main of <repo>, one landing per
repository at a time. repo-land waits for the repository's landing queue,
fetches the remote, rebases the commits between main and <ref> onto the
current main in a temporary clone, refuses unless `git range-diff` shows
every reviewed patch unchanged, runs the test command in the clone, then
pushes main (through the Betterleaks push gate) when the repository has the
remote and fast-forwards the local main. The reviewed range must be linear:
merge commits are refused. Untracked or ignored files where the landing puts
files are never overwritten and stop it before the push. When the landing is
already on the remote main, a rerun only fast-forwards the local main.

<repo> is the main checkout of a repository that passes git-repo-guard. <ref>
must resolve to <reviewed-sha>, after the fetch. The nix repository lands
with nix-land, never with repo-land.

  --expect SHA      the full reviewed commit ID (required)
  --test CMD        run CMD with bash in the rebased clone; nonzero fails the landing
  --onto BRANCH     the branch to land on (default main)
  --remote NAME     the remote to fetch and push (default origin); without it,
                    the landing stays local
  --wait SECONDS    how long to wait for the queue (default 3600)
  --dry-run         rebase, verify and test only; nothing is pushed or moved

The last line of output is LANDED <sha>, CHECKED <sha> after a dry run, or
FAILED <stage> <reason>. Every failure exits nonzero. The full log goes to
~/.local/state/repo-land/<repo>-<hash>/.

Environment: REPO_LAND_NIX_REPO (default /home/jesse/nix), refused as <repo>.
USAGE
}

repo='' ref='' expected_sha='' test_cmd='' onto=main remote=origin wait=3600 dry_run=''
need_value() {
  if (($# < 2)) || [[ -z $2 ]]; then
    echo "FAILED usage $1 needs a value"
    exit 2
  fi
}
while (($#)); do
  case $1 in
    --expect)
      need_value "$@"
      if [[ -n $expected_sha || ! $2 =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
        echo 'FAILED usage --expect needs one full commit ID'
        exit 2
      fi
      expected_sha=$2
      shift
      ;;
    --test)
      need_value "$@"
      test_cmd=$2
      shift
      ;;
    --onto)
      need_value "$@"
      onto=$2
      shift
      ;;
    --remote)
      need_value "$@"
      remote=$2
      shift
      ;;
    --wait)
      need_value "$@"
      [[ $2 =~ ^[0-9]+$ ]] || {
        echo 'FAILED usage --wait needs a number of seconds'
        exit 2
      }
      wait=$2
      shift
      ;;
    --dry-run) dry_run=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      usage >&2
      echo "FAILED usage unknown option $1"
      exit 2
      ;;
    *)
      if [[ -z $repo ]]; then
        repo=$1
      elif [[ -z $ref ]]; then
        ref=$1
      else
        usage >&2
        echo 'FAILED usage only one ref can be landed at a time'
        exit 2
      fi
      ;;
  esac
  shift
done
if [[ -z $repo || -z $ref || -z $expected_sha ]]; then
  usage >&2
  echo 'FAILED usage give <repo>, <ref> and --expect SHA'
  exit 2
fi

unset BETTERLEAKS_PUSH_BYPASS
export GIT_TERMINAL_PROMPT=0

# Sandboxes write these repositories, so no hook, fsmonitor or housekeeping runs from them.
# The push gate is a global config hook, which core.hooksPath leaves alone.
git() {
  command git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true \
    -c gc.auto=0 -c maintenance.auto=false "$@"
}

wt=''
cleanup() {
  if [[ -n $wt && -d $wt ]]; then
    chmod -R u+w -- "$wt" 2>/dev/null || true
    rm -rf -- "$wt"
  fi
}
trap cleanup EXIT

fail() {
  local stage=$1
  shift
  echo "repo-land: $stage failed: $*" >&2
  [[ -n ${log:-} ]] && echo "repo-land: log: $log" >&2
  echo "FAILED $stage $*" | tr '\n' ' ' | sed 's/ *$//'
  echo
  exit 1
}

say() { echo "repo-land: $*" >&2; }

repo=$(realpath -e -- "$repo") || fail preflight 'repository path does not exist'
nix_repo=$(realpath -m -- "${REPO_LAND_NIX_REPO:-/home/jesse/nix}")
[[ $repo != "$nix_repo" ]] || fail preflight "$repo lands with nix-land"
guard_out=$(git-repo-guard "$repo" 2>&1) || fail preflight "${guard_out//$'\n'/; }"
git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || fail preflight "$repo is not a git repository"
git check-ref-format "refs/heads/$onto" || fail usage "--onto $onto is not a branch name"
git check-ref-format "refs/remotes/$remote/$onto" || fail usage "--remote $remote is not a remote name"
# Sandboxes write the repository, so the lock and log stay outside it.
key=$(printf '%s' "$repo" | sha256sum | cut -c1-16)
state=${XDG_STATE_HOME:-$HOME/.local/state}/repo-land
log_dir=$state/$(basename "$repo")-$key
mkdir -p "$log_dir" || fail preflight "cannot create $log_dir"
log=$log_dir/$(date +%Y%m%dT%H%M%S)-$$-${ref//\//_}.log
: >"$log"

# The queue: one landing per repository, from the fetch to moving main.
lock=$state/$key.lock
exec 9<>"$lock" || fail queue "cannot open $lock"
if ! flock -n 9; then
  say "queued behind: $(head -c 300 "$lock" | tr '\n' ' ')"
  flock -w "$wait" 9 || fail queue "another landing still held $lock after ${wait}s"
fi
printf '%s pid %s since %s\n' "$ref" "$$" "$(date -Is)" >"$lock"

if git -C "$repo" config --get "remote.$remote.url" >/dev/null; then
  say "fetching $remote"
  git -C "$repo" fetch --quiet --no-tags "$remote" "+refs/heads/*:refs/remotes/$remote/*" >>"$log" 2>&1 ||
    fail fetch "git fetch $remote failed; see the log"
  base=$(git -C "$repo" rev-parse --verify --quiet "refs/remotes/$remote/$onto^{commit}") ||
    fail fetch "$remote has no $onto"
else
  say "no remote $remote: landing locally without a push"
  remote=''
fi

main_old=$(git -C "$repo" rev-parse --verify --quiet "refs/heads/$onto^{commit}") ||
  fail preflight "no local $onto"
if [[ -n $remote ]]; then
  # Local main may lag the remote, but commits nobody pushed would be published by the landing.
  git -C "$repo" merge-base --is-ancestor "$main_old" "$base" ||
    fail preflight "local $onto ($main_old) has commits that are not on $remote/$onto ($base); reconcile them first"
else
  base=$main_old
fi

ref_sha=''
for candidate in "refs/heads/$ref" "$ref"; do
  ref_sha=$(git -C "$repo" rev-parse --verify --quiet --end-of-options "$candidate^{commit}") && break
done
[[ -n $ref_sha ]] || fail preflight "cannot resolve $ref to a commit"
[[ $ref_sha == "$expected_sha" ]] || fail preflight "expected reviewed commit $expected_sha, found $ref_sha at $ref"
main_wt=$(git -C "$repo" worktree list --porcelain | awk -v b="branch refs/heads/$onto" '/^worktree /{w=substr($0,10)} $0==b{print w}')
# pre and post wrap update-main failures once the push has published the landing.
pre='' post=''
check_main() {
  if [[ -n $main_wt && $main_wt != "$repo" ]]; then
    fail update-main "$pre$onto is checked out in $main_wt, not $repo$post"
  fi
  if [[ -n $main_wt && -n $(git -C "$main_wt" status --porcelain --untracked-files=no) ]]; then
    fail update-main "$pre$onto is checked out with uncommitted changes in $main_wt$post"
  fi
  [[ $(git -C "$repo" rev-parse "refs/heads/$onto") == "$main_old" ]] ||
    fail update-main "${pre}local $onto moved during the landing$post"
}

# Checking out the target must never overwrite an untracked or ignored file.
check_obstructions() {
  local target=$1 path parent out blocked=()
  [[ -n $main_wt ]] || return 0
  while IFS= read -r -d '' path; do
    if [[ -e $main_wt/$path || -L $main_wt/$path ]]; then
      # A tracked directory the landing replaces with a file goes away cleanly, unless it
      # also holds untracked or ignored content.
      if [[ -d $main_wt/$path && ! -L $main_wt/$path ]] &&
        [[ $(git -C "$repo" --literal-pathspecs ls-tree --full-tree --format='%(objecttype)' "$main_old" -- "$path") == tree ]] &&
        [[ -z $(git -C "$main_wt" --literal-pathspecs ls-files --others --directory -- "$path/") ]]; then
        continue
      fi
      blocked+=("$path")
      continue
    fi
    parent=$(dirname -- "$path")
    while [[ $parent != . ]]; do
      if [[ -L $main_wt/$parent || (-e $main_wt/$parent && ! -d $main_wt/$parent) ]] &&
        [[ -z $(git -C "$repo" --literal-pathspecs ls-tree --full-tree "$main_old" -- "$parent") ]]; then
        blocked+=("$parent")
        break
      fi
      parent=$(dirname -- "$parent")
    done
  done < <(git -C "$repo" diff -z --name-only --no-renames --diff-filter=A "$main_old" "$target")
  if ((${#blocked[@]})); then
    fail update-main "${pre}untracked or ignored files in $main_wt are in the way: $(printf '%s, ' "${blocked[@]:0:10}" | sed 's/, $//'); move them aside$post"
  fi
  out=$(git -C "$main_wt" read-tree -n -m -u "$main_old" "$target" 2>&1) ||
    fail update-main "${pre}$onto cannot be checked out in $main_wt: ${out//$'\n'/; }$post"
}

fast_forward() {
  local target=$1
  check_main
  check_obstructions "$target"
  if [[ -n $main_wt ]]; then
    git -C "$main_wt" merge --ff-only --no-overwrite-ignore --quiet "$target" >>"$log" 2>&1 ||
      fail update-main "${pre}cannot fast-forward $onto in $main_wt$post"
  else
    git -C "$repo" update-ref -m "repo-land: $ref" "refs/heads/$onto" "$target" "$main_old" ||
      fail update-main "${pre}local $onto moved during the landing$post"
  fi
  [[ $(git -C "$repo" rev-parse "refs/heads/$onto") == "$target" ]] ||
    fail update-main "$onto is not $target after the update; something else moved it"
}

# A landing already on the remote main, from an earlier run whose local update failed or from
# no rebase at all: only the local main is left to move.
record=$log_dir/landed/$expected_sha
landed_before=''
if [[ -f $record ]]; then
  read -r landed_before <"$record" || landed_before=''
  if ! [[ $landed_before =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] ||
    ! git -C "$repo" merge-base --is-ancestor "$landed_before" "$base" 2>/dev/null; then
    landed_before=''
  fi
fi
if [[ -z $landed_before ]] && git -C "$repo" merge-base --is-ancestor "$expected_sha" "$base"; then
  landed_before=$expected_sha
fi
if [[ -n $landed_before ]]; then
  if git -C "$repo" merge-base --is-ancestor "$landed_before" "$main_old"; then
    say "$ref already landed as $landed_before"
    echo "LANDED $landed_before"
    exit 0
  fi
  if [[ -n $dry_run ]]; then
    say "dry run: $ref already landed on $remote/$onto as $landed_before; local $onto is behind"
    echo "CHECKED $landed_before"
    exit 0
  fi
  say "$ref already landed on $remote/$onto as $landed_before; fast-forwarding local $onto"
  pre="$landed_before is on $remote/$onto, but " post="; then run repo-land again to fast-forward local $onto"
  fast_forward "$landed_before"
  echo "LANDED $landed_before"
  exit 0
fi

# A clone outside the repository: the repository's config, hooks and filters never apply,
# and fetching checks every object's hash.
wt=$(mktemp -d "${TMPDIR:-/tmp}/repo-land.XXXXXX")
{
  git init --quiet --template= "$wt" &&
    git -C "$wt" fetch --quiet --no-tags "$repo" "$base:refs/land/base" "$expected_sha:refs/land/reviewed"
} >>"$log" 2>&1 || fail preflight 'cannot create the temporary clone'
cd "$wt" || fail preflight "cannot enter $wt"
[[ $(git rev-parse refs/land/base) == "$base" && $(git rev-parse refs/land/reviewed) == "$expected_sha" ]] ||
  fail preflight 'the clone does not hold the base and the reviewed commit'

fork=$(git merge-base refs/land/base refs/land/reviewed) || fail rebase "$ref shares no history with $onto"
# Rebase and range-diff both skip merges, so content that lives only in a merge would vanish.
mapfile -t merges < <(git rev-list --merges "$fork..$expected_sha")
if ((${#merges[@]})); then
  fail rebase "the reviewed range holds ${#merges[@]} merge commit(s), such as ${merges[0]:0:12} ($(git log -1 --format=%s "${merges[0]}")); make $ref linear on $onto and review it again"
fi
reviewed_count=$(git rev-list --count "$fork..$expected_sha")
behind=$(git rev-list --count "$fork..$base")
say "$ref at ${expected_sha:0:12}: $reviewed_count reviewed commit(s), $behind commit(s) behind $onto at ${base:0:12}"

git switch --quiet -c land "$expected_sha" >>"$log" 2>&1 || fail rebase 'cannot check out the reviewed commit'
if ! git -c rebase.autoSquash=false -c rebase.updateRefs=false rebase --onto "$base" "$fork" land >>"$log" 2>&1; then
  stopped=$(git rev-parse --verify --quiet REBASE_HEAD) || stopped=''
  conflicts=$(git diff --name-only --diff-filter=U | head -n 10 | paste -sd, -)
  git rebase --abort >/dev/null 2>&1 || true
  if [[ -n $stopped ]]; then
    fail rebase "reviewed commit ${stopped:0:12} ($(git log -1 --format=%s "$stopped")) conflicts with $onto${conflicts:+ in: $conflicts}; rebase $ref on $onto and review it again"
  fi
  fail rebase 'git rebase failed; see the log'
fi
landed=$(git rev-parse HEAD)

# Every reviewed patch must come through the rebase identical: same message, author and
# diff, context lines included, in the same order.
range_diff=$(git range-diff --no-color --no-dual-color -s "$fork..$expected_sha" "$base..$landed" 2>>"$log") ||
  fail range-diff 'git range-diff failed; see the log'
git range-diff --no-color --no-dual-color "$fork..$expected_sha" "$base..$landed" >>"$log" 2>&1 || true
pair='^ *([0-9]+|-): +[0-9a-f-]+ ([=!<>]) +([0-9]+|-): +[0-9a-f-]+ (.*)$'
same=0 changed=()
while IFS= read -r line; do
  [[ $line =~ $pair ]] || continue
  old=${BASH_REMATCH[1]} mark=${BASH_REMATCH[2]} new=${BASH_REMATCH[3]} subject=${BASH_REMATCH[4]}
  if [[ $mark == = && $old == "$new" ]]; then
    same=$((same + 1))
    continue
  fi
  case $mark in
    '<') changed+=("patch $old ($subject) is missing after the rebase") ;;
    '>') changed+=("the rebase added patch $new ($subject)") ;;
    '=') changed+=("patch $old ($subject) moved to position $new") ;;
    *) changed+=("patch $old ($subject) changed") ;;
  esac
done <<<"$range_diff"
if ((${#changed[@]} || same != reviewed_count)); then
  ((${#changed[@]})) || changed=("range-diff matched $same of $reviewed_count reviewed patches")
  fail range-diff "$(printf '%s; ' "${changed[@]:0:5}" | sed 's/; $//'); the rebased branch needs another review"
fi
say "range-diff: all $same patch(es) unchanged on ${base:0:12}"

if [[ -n $test_cmd ]]; then
  say "testing: $test_cmd (log: $log)"
  test_status=0 test_log=$wt.test
  REPO_LAND_REPO=$repo bash -c "$test_cmd" </dev/null >"$test_log" 2>&1 9>&- || test_status=$?
  cat "$test_log" >>"$log"
  last=$(tail -n 1 "$test_log" | cut -c1-200)
  rm -f -- "$test_log"
  ((test_status == 0)) || fail test "test command exited $test_status${last:+: $last}"
fi

if [[ -n $dry_run ]]; then
  say "dry run: not landing $landed"
  echo "CHECKED $landed"
  exit 0
fi

check_main
{
  git update-ref "refs/heads/$onto" "$landed" &&
    git -C "$repo" fetch --quiet --no-tags "$wt" "refs/heads/$onto" &&
    [[ $(git -C "$repo" rev-parse FETCH_HEAD) == "$landed" ]]
} >>"$log" 2>&1 || fail update-main "cannot fetch $landed into $repo"
check_obstructions "$landed"

if [[ -n $remote ]]; then
  git -C "$repo" config --get hook.betterleaks-push-gate.event >/dev/null ||
    fail push 'the Betterleaks push gate is not configured for this git'
  url=$(git -C "$repo" remote get-url --push "$remote") || fail push "no push URL for $remote"
  say "pushing $landed to $remote/$onto"
  # Not forced: a remote main that moved since the fetch refuses the push.
  if ! git push "$url" "$landed:refs/heads/$onto" >>"$log" 2>&1; then
    now=$(git ls-remote "$url" "refs/heads/$onto" 2>>"$log" | cut -f1)
    [[ -n $now && $now != "$base" ]] &&
      fail push "$remote/$onto moved to $now since the fetch; run repo-land again"
    fail push "git push was refused (Betterleaks or the remote); see the log"
  fi
  if ! { mkdir -p "$log_dir/landed" && printf '%s\n' "$landed" >"$record"; }; then
    say "pushed, but could not record the landing in $record"
  fi
  git -C "$repo" fetch --quiet --no-tags "$remote" "+refs/heads/$onto:refs/remotes/$remote/$onto" >>"$log" 2>&1 ||
    say "pushed, but could not refresh $remote/$onto"
  pre="pushed $landed, but " post="; then run repo-land again to fast-forward local $onto"
fi

fast_forward "$landed"
echo "LANDED $landed"
