# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: repo-land [options] <repo> <ref> --expect <reviewed-sha> [--test "<cmd>"]

Land the reviewed commits of <ref> on main of <repo>, one landing per
repository at a time. repo-land waits for the repository's landing queue,
fetches main from the remote into a temporary clone, rebases the commits
between main and <ref> onto it, refuses unless `git range-diff` shows every
reviewed patch unchanged, runs the test command, pushes main (through the
Betterleaks push gate) when the repository has the remote, and fast-forwards
the local main. The reviewed range must be linear: merge commits are refused.
Untracked or ignored files where the landing puts files are never overwritten
and stop it before the push. When the landing is already on the remote main,
a rerun only fast-forwards the local main.

<repo> is the main checkout of a repository that passes git-repo-guard, which
is checked again before every Git command that reads it; those commands read
only its own config, never system or global config, and never enter its
submodules. The remote has one URL for fetch and push: a pushurl that differs
is refused. <ref> is a local
branch or commit, or <remote>/<branch>, and must resolve to <reviewed-sha>.
The nix repository, its clones and anything sharing its history land with
nix-land, never with repo-land.

  --expect SHA      the full reviewed commit ID (required)
  --test CMD        run CMD with bash in the rebased clone, with a minimal
                    environment (HOME, PATH, locale, proxies, REPO_LAND_REPO);
                    nonzero fails the landing, and its leftover processes are killed
  --onto BRANCH     the branch to land on (default main)
  --remote NAME     the remote to fetch and push (default origin); without it,
                    the landing stays local
  --wait SECONDS    how long to wait for the queue (default 3600)
  --dry-run         rebase, verify and test only; nothing is pushed or moved

The last line of output is LANDED <sha>, CHECKED <sha> after a dry run, or
FAILED <stage> <reason>. Every failure exits nonzero. The full log goes to
~/.local/state/repo-land/<repo>-<id>/.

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
      [[ $2 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || {
        echo 'FAILED usage --remote needs a plain remote name'
        exit 2
      }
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
export GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1

# Sandboxes write these repositories, so no hook, fsmonitor, submodule or housekeeping runs
# from them. The push gate is a global config hook, which core.hooksPath leaves alone.
git_safe=(-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true
  -c gc.auto=0 -c maintenance.auto=false -c submodule.recurse=false -c fetch.recurseSubmodules=false
  -c push.recurseSubmodules=no -c diff.ignoreSubmodules=all -c status.submoduleSummary=false)
git() {
  command git "${git_safe[@]}" "$@"
}

wt='' pc='' test_log='' test_pid='' bare_home=''
cleanup() {
  if [[ -n $test_pid ]]; then
    kill -KILL -- "-$test_pid" 2>/dev/null || true
  fi
  if [[ -n $test_log ]]; then
    rm -f -- "$test_log"
  fi
  local dir
  for dir in "$wt" "$pc" "$bare_home"; do
    if [[ -n $dir && -d $dir ]]; then
      chmod -R u+w -- "$dir" 2>/dev/null || true
      rm -rf -- "$dir"
    fi
  done
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The caller's stdout and stderr, so a refusal inside a helper whose output goes to the log
# still ends with its FAILED line where the caller reads it.
exec 3>&1 4>&2
fail() {
  local stage=$1
  shift
  echo "repo-land: $stage failed: $*" >&4
  [[ -n ${log:-} ]] && echo "repo-land: log: $log" >&4
  { echo "FAILED $stage $*" | tr '\n' ' ' | sed 's/ *$//' && echo; } >&3
  exit 1
}

say() { echo "repo-land: $*" >&4; }

# Config values are parsed from the file, never evaluated.
config_get_all() {
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null command git -C / config --file "$1" --no-includes --get-all "$2"
}
config_get_regexp() {
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null command git -C / config --file "$1" --no-includes --get-regexp "$2"
}

url_host='[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?'
url_user='[A-Za-z0-9._][A-Za-z0-9._-]*'
url_re="^(https://([^/@[:space:]]+@)?$url_host(:[0-9]+)?/|ssh://($url_user@)?$url_host(:[0-9]+)?/|$url_user@$url_host:)"
# Only spellings normalize_url can compare: no escapes, queries, fragments or dot segments.
valid_url() {
  local path
  [[ $1 =~ $url_re ]] || return 1
  path=${1#"${BASH_REMATCH[0]}"}
  path=/${path#/}
  [[ $path != *[%?#\\[:space:]]* && $path != *//* && ! $path =~ /\.\.?(/|$) ]]
}

# host/path, so scp, ssh and https spellings of one repository compare equal.
normalize_url() {
  local url=${1,,} host path old=''
  if [[ $url == *://* ]]; then
    url=${url#*://}
    host=${url%%/*}
    path=${url#"$host"}
  else
    host=${url%%:*}
    path=${url#*:}
  fi
  host=${host##*@}
  host=${host%%:*}
  host=${host#www.}
  [[ $host != ssh.github.com ]] || host=github.com
  while [[ $path != "$old" ]]; do
    old=$path
    path=${path#/}
    path=${path%/}
    path=${path%.git}
  done
  printf '%s/%s\n' "$host" "$path"
}

repo=$(realpath -e -- "$repo") || fail preflight 'repository path does not exist'
git_dir=$repo/.git
nix_repo=$(realpath -m -- "${REPO_LAND_NIX_REPO:-/home/jesse/nix}")
if [[ $repo == "$nix_repo" || $repo -ef $nix_repo || (-e $nix_repo/.git && $git_dir -ef $nix_repo/.git) ]]; then
  fail preflight "$repo is the nix repository; it lands with nix-land"
fi

# Before every Git command that reads the repository: sandboxes can rewrite it at any time.
# A symlink could point the refs, objects or index Git writes at another repository.
guard_repo() {
  local out
  out=$(git-repo-guard "$repo" 2>&1) || fail guard "${out//$'\n'/; }"
  out=$(cd -- "$git_dir" && find . \( -type l -print \) -o \( \( -path './objects/??' -o -path './objects/pack' \) -prune \)) ||
    fail guard "cannot scan $git_dir for symlinks"
  [[ -z $out ]] || fail guard "symlinks in $git_dir: $(head -n 3 <<<"$out" | paste -sd, -)"
}
# Git in the repository reads only its guarded config: no system or global config, and
# no attributes or ignore files from the home directory.
bare_home=$(mktemp -d "${TMPDIR:-/tmp}/repo-land-home.XXXXXX") || fail preflight 'cannot create an empty home'
# In a command substitution, guard_repo goes first on its own: its failure must end the landing.
repo_git() {
  env -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    HOME="$bare_home" XDG_CONFIG_HOME="$bare_home" git "${git_safe[@]}" -C "$repo" "$@"
}
rgit() {
  guard_repo
  repo_git "$@"
}
# Fetch from the repository into the current clone; upload-pack runs there with the same
# guarded environment.
fetch_from_repo() {
  guard_repo
  env -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    HOME="$bare_home" XDG_CONFIG_HOME="$bare_home" git "${git_safe[@]}" -c protocol.file.allow=always \
    fetch --quiet --no-tags -- "$repo" "$@"
}
guard_repo
git check-ref-format "refs/heads/$onto" || fail usage "--onto $onto is not a branch name"

# Sandboxes write the repository, so the lock and logs stay in a private directory outside it.
id=$(stat -c '%d-%i' -- "$git_dir") || fail preflight "cannot stat $git_dir"
state=${XDG_STATE_HOME:-$HOME/.local/state}/repo-land
log_dir=$state/$(basename -- "$repo")-$id
if ! { install -d -m 700 -- "$state" "$log_dir" && chmod 700 -- "$state" "$log_dir"; }; then
  fail preflight "cannot create $log_dir"
fi
log=$log_dir/$(date +%Y%m%dT%H%M%S)-$$-${ref//\//_}.log
(umask 077 && : >"$log") || fail preflight "cannot create $log"

# The queue: one landing per repository, from the fetch to moving main.
lock=$state/$id.lock
(umask 077 && : >>"$lock") || fail queue "cannot create $lock"
exec 9<>"$lock" || fail queue "cannot open $lock"
if ! flock -n 9; then
  say "queued behind: $(head -c 300 "$lock" | tr '\n' ' ')"
  flock -w "$wait" 9 || fail queue "another landing still held $lock after ${wait}s"
fi
printf '%s pid %s since %s\n' "$ref" "$$" "$(date -Is)" >"$lock"

guard_repo
# One URL fetches the base and takes the push, so what lands sits on what was checked.
url=''
mapfile -t urls < <(config_get_all "$git_dir/config" "remote.$remote.url")
if ((${#urls[@]})); then
  mapfile -t push_urls < <(config_get_all "$git_dir/config" "remote.$remote.pushurl")
  ((${#urls[@]} == 1 && ${#push_urls[@]} <= 1)) || fail preflight "$remote has more than one URL"
  url=${urls[0]}
  if ((${#push_urls[@]})) && [[ ${push_urls[0]} != "$url" ]]; then
    fail preflight "$remote pushes to ${push_urls[0]} but fetches from $url; remove its pushurl"
  fi
  valid_url "$url" || fail preflight "$remote has an unexpected kind of URL"
else
  say "no remote $remote: landing locally without a push"
  remote=''
fi

if [[ -n $remote && -f $nix_repo/.git/config ]]; then
  normalized=$(normalize_url "$url") && [[ -n $normalized ]] || fail preflight "cannot read $remote's URL"
  while read -r _ nix_url; do
    if [[ $normalized == "$(normalize_url "$nix_url")" ]]; then
      fail preflight "$remote points at the nix repository ($url); it lands with nix-land"
    fi
  done < <(config_get_regexp "$nix_repo/.git/config" '^remote\..*\.(push)?url$')
fi

# Host-only clones: the repository's config, hooks and refs never decide what lands, and
# fetching into them checks every object's hash.
wt=$(mktemp -d "${TMPDIR:-/tmp}/repo-land.XXXXXX")
git init --quiet --template= "$wt" >>"$log" 2>&1 || fail preflight 'cannot create the temporary clone'
cd "$wt" || fail preflight "cannot enter $wt"

remote_ref=''
if [[ -n $remote && $ref == "$remote/"* ]]; then
  remote_ref=${ref#"$remote/"}
  git check-ref-format "refs/heads/$remote_ref" || fail usage "$ref is not a branch of $remote"
fi
if [[ -n $remote ]]; then
  say "fetching $remote"
  refspecs=("+refs/heads/$onto:refs/land/base")
  [[ -z $remote_ref ]] || refspecs+=("+refs/heads/$remote_ref:refs/land/ref")
  git fetch --quiet --no-tags -- "$url" "${refspecs[@]}" >>"$log" 2>&1 ||
    fail fetch "git fetch $remote failed, or it has no $onto${remote_ref:+ or $remote_ref}; see the log"
fi

fetch_from_repo "+refs/heads/$onto:refs/land/local" >>"$log" 2>&1 ||
  fail preflight "no local $onto"
main_old=$(git rev-parse --verify --quiet 'refs/land/local^{commit}') || fail preflight "no local $onto"
if [[ -n $remote ]]; then
  base=$(git rev-parse --verify --quiet 'refs/land/base^{commit}') || fail fetch "$remote has no $onto"
  # Local main may lag the remote, but commits nobody pushed would be published by the landing.
  git merge-base --is-ancestor "$main_old" "$base" ||
    fail preflight "local $onto ($main_old) has commits that are not on $remote/$onto ($base); reconcile them first"
else
  base=$main_old
  git update-ref refs/land/base "$base"
fi

ref_sha=''
if [[ -n $remote_ref ]]; then
  ref_sha=$(git rev-parse --verify --quiet 'refs/land/ref^{commit}') || ref_sha=''
else
  for candidate in "refs/heads/$ref" "$ref"; do
    guard_repo
    ref_sha=$(repo_git rev-parse --verify --quiet --end-of-options "$candidate^{commit}") && break
  done
fi
[[ -n $ref_sha ]] || fail preflight "cannot resolve $ref to a commit"
[[ $ref_sha == "$expected_sha" ]] || fail preflight "expected reviewed commit $expected_sha, found $ref_sha at $ref"
if [[ -z $remote_ref ]]; then
  fetch_from_repo "$expected_sha:refs/land/reviewed" >>"$log" 2>&1 ||
    fail preflight "cannot fetch $expected_sha from $repo"
else
  git update-ref refs/land/reviewed "$expected_sha"
fi
[[ $(git rev-parse 'refs/land/reviewed^{commit}') == "$expected_sha" ]] ||
  fail preflight 'the clone does not hold the reviewed commit'

# A second clone of the nix repository, under any path or URL, still shares its history.
if [[ -d $nix_repo/.git ]]; then
  guard_out=$(git-repo-guard "$nix_repo" 2>&1) || fail preflight "cannot check against $nix_repo: ${guard_out//$'\n'/; }"
  nix_roots=$(git -C "$nix_repo" rev-list --max-parents=0 refs/heads/main 2>>"$log") ||
    fail preflight "cannot read the root commits of $nix_repo"
  roots=$(git rev-list --max-parents=0 refs/land/base refs/land/reviewed refs/land/local)
  if [[ -n $nix_roots ]] && grep -qxFf <(printf '%s\n' "$nix_roots") <<<"$roots"; then
    fail preflight "$repo shares history with the nix repository; it lands with nix-land"
  fi
fi

# cl is the clone later steps trust: the working clone, or after the test, a fresh copy.
cl=$wt
pre='' post=''
check_main() {
  local main_wt dirty local_main
  guard_repo
  main_wt=$(repo_git worktree list --porcelain | awk -v b="branch refs/heads/$onto" '/^worktree /{w=substr($0,10)} $0==b{print w}')
  if [[ -n $main_wt && $main_wt != "$repo" ]]; then
    fail update-main "$pre$onto is checked out in $main_wt, not $repo$post"
  fi
  checked_out=${main_wt:+1}
  if [[ -n $checked_out ]]; then
    # Never --ignore-submodules=none: git status would run Git inside every submodule.
    guard_repo
    dirty=$(repo_git status --porcelain --untracked-files=no --ignore-submodules=all)
    [[ -z $dirty ]] || fail update-main "$pre$onto is checked out with uncommitted changes in $repo$post"
  fi
  guard_repo
  local_main=$(repo_git rev-parse --verify --quiet "refs/heads/$onto") || local_main=''
  [[ $local_main == "$main_old" ]] || fail update-main "${pre}local $onto moved during the landing$post"
}

bring_into_repo() {
  local target=$1 fetched
  git -C "$cl" update-ref refs/land/target "$target" >>"$log" 2>&1 ||
    fail update-main "${pre}cannot fetch $target into $repo$post"
  rgit fetch --quiet --no-tags -- "$cl" refs/land/target >>"$log" 2>&1 ||
    fail update-main "${pre}cannot fetch $target into $repo$post"
  guard_repo
  fetched=$(repo_git rev-parse FETCH_HEAD) || fetched=''
  [[ $fetched == "$target" ]] || fail update-main "${pre}cannot fetch $target into $repo$post"
}

# Checking out the target must never overwrite an untracked or ignored file.
check_obstructions() {
  local target=$1 path parent out others blocked=()
  [[ -n $checked_out ]] || return 0
  bring_into_repo "$target"
  while IFS= read -r -d '' path; do
    if [[ -e $repo/$path || -L $repo/$path ]]; then
      # A tracked directory the landing replaces with a file goes away cleanly, unless it
      # also holds untracked or ignored content.
      if [[ -d $repo/$path && ! -L $repo/$path ]] &&
        [[ $(git -C "$cl" --literal-pathspecs ls-tree --full-tree --format='%(objecttype)' "$main_old" -- "$path") == tree ]]; then
        guard_repo
        others=$(repo_git --literal-pathspecs ls-files --others --directory -- "$path/") || others=unknown
        [[ -n $others ]] || continue
      fi
      blocked+=("$path")
      continue
    fi
    parent=$(dirname -- "$path")
    while [[ $parent != . ]]; do
      if [[ -L $repo/$parent || (-e $repo/$parent && ! -d $repo/$parent) ]] &&
        [[ -z $(git -C "$cl" --literal-pathspecs ls-tree --full-tree "$main_old" -- "$parent") ]]; then
        blocked+=("$parent")
        break
      fi
      parent=$(dirname -- "$parent")
    done
  done < <(git -C "$cl" diff -z --name-only --no-renames --diff-filter=A "$main_old" "$target")
  if ((${#blocked[@]})); then
    fail update-main "${pre}untracked or ignored files in $repo are in the way: $(printf '%s, ' "${blocked[@]:0:10}" | sed 's/, $//'); move them aside$post"
  fi
  guard_repo
  out=$(repo_git read-tree -n -m -u "$main_old" "$target" 2>&1) ||
    fail update-main "${pre}$onto cannot be checked out in $repo: ${out//$'\n'/; }$post"
}

fast_forward() {
  local target=$1 now
  check_main
  # Never rewind: the local main must already be part of what it moves to.
  git -C "$cl" merge-base --is-ancestor "$main_old" "$target" ||
    fail update-main "${pre}local $onto ($main_old) is not an ancestor of $target$post"
  if [[ -n $checked_out ]]; then
    check_obstructions "$target"
    rgit merge --ff-only --no-overwrite-ignore --quiet "$target" >>"$log" 2>&1 ||
      fail update-main "${pre}cannot fast-forward $onto in $repo$post"
  else
    bring_into_repo "$target"
    rgit update-ref -m "repo-land: $ref" "refs/heads/$onto" "$target" "$main_old" ||
      fail update-main "${pre}local $onto moved during the landing$post"
  fi
  guard_repo
  now=$(repo_git rev-parse "refs/heads/$onto") || now=''
  [[ $now == "$target" ]] || fail update-main "$onto is not $target after the update; something else moved it"
  if [[ -n $remote ]]; then
    rgit update-ref "refs/remotes/$remote/$onto" "$target" >>"$log" 2>&1 || say "could not update $remote/$onto in $repo"
  fi
}

# A landing already on the remote main, from an earlier run whose local update failed or from
# no rebase at all: only the local main is left to move.
record_scope=$(printf '%s\n%s\n' "${url:-local}" "$onto" | sha256sum | cut -c1-16)
record=$log_dir/landed/$record_scope/$expected_sha
landed_before=''
if [[ -f $record ]]; then
  read -r landed_before <"$record" || landed_before=''
  if ! [[ $landed_before =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] ||
    ! git merge-base --is-ancestor "$landed_before" "$base" 2>/dev/null; then
    landed_before=''
  fi
fi
if [[ -z $landed_before ]] && git merge-base --is-ancestor "$expected_sha" "$base"; then
  landed_before=$expected_sha
fi
if [[ -n $landed_before ]]; then
  if git merge-base --is-ancestor "$landed_before" "$main_old"; then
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
  test_env=("REPO_LAND_REPO=$repo")
  for name in HOME PATH USER LOGNAME SHELL LANG LANGUAGE LC_ALL LC_CTYPE TERM TZ TMPDIR NIX_PATH \
    NIX_SSL_CERT_FILE SSL_CERT_FILE http_proxy https_proxy all_proxy no_proxy HTTP_PROXY HTTPS_PROXY \
    ALL_PROXY NO_PROXY; do
    if [[ -v $name ]]; then
      test_env+=("$name=${!name}")
    fi
  done
  test_log=$log_dir/$(basename -- "$log" .log).test
  (umask 077 && : >"$test_log") || fail test "cannot create $test_log"
  test_status=0
  # Its own session, so whatever it leaves running is killed with it.
  setsid -w env -i "${test_env[@]}" bash -c "$test_cmd" </dev/null >>"$test_log" 2>&1 3>&- 4>&- 9>&- &
  test_pid=$!
  wait "$test_pid" || test_status=$?
  kill -KILL -- "-$test_pid" 2>/dev/null || true
  test_pid=''
  cat "$test_log" >>"$log"
  last=$(tail -n 1 "$test_log" | cut -c1-200)
  rm -f -- "$test_log"
  test_log=''
  ((test_status == 0)) || fail test "test command exited $test_status${last:+: $last}"
fi

if [[ -n $dry_run ]]; then
  say "dry run: not landing $landed"
  echo "CHECKED $landed"
  exit 0
fi

# The test could rewrite the working clone, so the push goes from a fresh copy whose fetch
# rehashes every object, after checking the clone, with the committed tree checked out.
if [[ -n $test_cmd ]]; then
  out=$(git-repo-guard "$wt" 2>&1) || fail test "the test changed the clone's Git config or hooks: ${out//$'\n'/; }"
  head_now=$(git rev-parse --verify --quiet HEAD) || head_now=''
  [[ $head_now == "$landed" ]] || fail test 'the test moved the clone off the landing'
  replaced=$(git for-each-ref refs/replace)
  [[ -z $replaced && ! -e $wt/.git/info/grafts && ! -e $wt/.git/shallow ]] ||
    fail test 'the test added replace refs, grafts or a shallow file to the clone'
fi
pc=$(mktemp -d "${TMPDIR:-/tmp}/repo-land.XXXXXX")
{
  git init --quiet --template= "$pc" &&
    git -C "$pc" fetch --quiet --no-tags -- "$wt" "$base:refs/land/base" "$main_old:refs/land/local" "$landed:refs/land/landed" &&
    [[ $(git -C "$pc" rev-parse refs/land/base) == "$base" && $(git -C "$pc" rev-parse refs/land/local) == "$main_old" &&
    $(git -C "$pc" rev-parse refs/land/landed) == "$landed" ]] &&
    git -C "$pc" checkout --quiet --detach "$landed"
} >>"$log" 2>&1 || fail push "cannot copy $landed into a fresh clone; see the log"
cl=$pc
cd "$pc" || fail push "cannot enter $pc"

check_main
check_obstructions "$landed"

if [[ -n $remote ]]; then
  if ! git config --get hook.betterleaks-push-gate.event >/dev/null ||
    ! git config --get hook.betterleaks-push-gate.command >/dev/null; then
    fail push 'the Betterleaks push gate is not configured for this git'
  fi
  say "pushing $landed to $remote/$onto"
  # Not forced: a remote main that moved since the fetch refuses the push.
  if ! git push -- "$url" "$landed:refs/heads/$onto" >>"$log" 2>&1; then
    now=$(git ls-remote -- "$url" "refs/heads/$onto" 2>>"$log" | cut -f1)
    if [[ -n $now && $now != "$base" ]]; then
      fail push "$remote/$onto moved to $now since the fetch; run repo-land again"
    fi
    fail push "git push was refused (Betterleaks or the remote); see the log"
  fi
  if ! (umask 077 && mkdir -p -- "${record%/*}" && printf '%s\n' "$landed" >"$record"); then
    say "pushed, but could not record the landing in $record"
  fi
  pre="pushed $landed, but " post="; then run repo-land again to fast-forward local $onto"
fi

fast_forward "$landed"
echo "LANDED $landed"
