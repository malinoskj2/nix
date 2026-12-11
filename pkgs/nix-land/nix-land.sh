# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: nix-land [--dry-run] [--no-switch] [--no-refresh] <branch|--from-worktree PATH> --expect SHA

Merge the reviewed commit SHA of <branch> into main of the nix repository in a
temporary clone, run `nix flake check` and rust-lints on any Rust the branch changes, push main
(through the Betterleaks push gate), move the local main, run host-switch and
then bot-sandbox-refresh. It prunes stale remote-tracking refs, which sandboxes can't. Local main must equal origin/main, and the repository
must pass git-repo-guard; git runs without the repository's hooks or fsmonitor.

The flake check stops at its first failed build. When the only failures are VM tests that
timed out or orca-ade tests that timed out under load, it runs once more.

  --dry-run     merge and check only; push, main, switch and refresh are skipped
  --no-switch   stop after pushing and moving main
  --no-refresh  skip restarting idle bots' sandboxes after the switch
  --from-worktree PATH  land the committed HEAD of a linked nix worktree, including a detached HEAD
  --expect SHA         the full reviewed commit ID; required, and the branch or worktree HEAD
                       must still point at it

The last line of output is LANDED <sha>, CHECKED <sha> after a dry run, or
FAILED <stage> <reason>. Every failure exits nonzero. The full log goes to
<repo>/.tmp/nix-land/.

Environment: NIX_LAND_REPO (default /home/jesse/nix).
USAGE
}

repo=${NIX_LAND_REPO:-/home/jesse/nix}
dry_run='' switch=1 refresh=1 branch='' source_worktree='' expected_sha=''
while (($#)); do
  case $1 in
    --dry-run) dry_run=1 ;;
    --no-switch) switch='' ;;
    --no-refresh) refresh='' ;;
    --from-worktree)
      if (($# < 2)) || [[ -z $2 || $2 == -* || -n $branch || -n $source_worktree ]]; then
        echo 'FAILED usage --from-worktree needs a path and replaces the branch argument'
        exit 2
      fi
      source_worktree=$2
      shift
      ;;
    --expect)
      if (($# < 2)) || [[ -n $expected_sha || ! $2 =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
        echo 'FAILED usage --expect needs one full commit ID'
        exit 2
      fi
      expected_sha=$2
      shift
      ;;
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
      if [[ -n $branch || -n $source_worktree ]]; then
        usage >&2
        echo 'FAILED usage only one branch can be landed at a time'
        exit 2
      fi
      branch=$1
      ;;
  esac
  shift
done
if [[ -z $branch && -z $source_worktree ]]; then
  usage >&2
  echo 'FAILED usage give a branch or --from-worktree PATH'
  exit 2
fi
# Sandboxes can move branches, so only the reviewed commit lands.
if [[ -z $expected_sha ]]; then
  echo 'FAILED usage --expect SHA is required: pass the full reviewed commit ID'
  exit 2
fi

# The push gate's bypass belongs to the human; never inherit it.
unset BETTERLEAKS_PUSH_BYPASS
export GIT_TERMINAL_PROMPT=0

# Sandboxes write objects, branches and worktree admin directories into the repository, so no
# hook, fsmonitor or other repository-controlled program runs here. The push gate is a global
# config hook, which core.hooksPath leaves alone. Housekeeping never starts, since it would run
# gc.recentObjectsHook.
git() {
  command git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true \
    -c gc.auto=0 -c maintenance.auto=false "$@"
}

wt='' check_log=''
cleanup() {
  [[ -n $check_log ]] && rm -f -- "$check_log"
  if [[ -n $wt && -d $wt ]]; then
    chmod -R u+w -- "$wt" 2>/dev/null || true
    rm -rf -- "$wt"
  fi
}
trap cleanup EXIT

fail() {
  local stage=$1
  shift
  echo "nix-land: $stage failed: $*" >&2
  [[ -n ${log:-} ]] && echo "nix-land: log: $log" >&2
  echo "FAILED $stage $*" | tr '\n' ' ' | sed 's/ *$//'
  echo
  exit 1
}

say() { echo "nix-land: $*" >&2; }

guard_out=$(git-repo-guard "$repo" 2>&1) || fail preflight "${guard_out//$'\n'/; }"
git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || fail preflight "$repo is not a git repository"
log_dir=$repo/.tmp/nix-land
mkdir -p "$log_dir" || fail preflight "cannot create $log_dir"

# One landing at a time: the lock covers everything from reading main to the switch.
lock=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)/nix-land.lock
exec 9>"$lock" || fail preflight "cannot open $lock"
flock -n 9 || fail preflight "another nix-land is running (lock $lock)"

source_ref=refs/heads/$branch
if [[ -n $source_worktree ]]; then
  source_worktree=$(realpath -e -- "$source_worktree") || fail preflight 'worktree path does not exist'
  worktree_admin=$(git -C "$repo" rev-parse --path-format=absolute --git-path worktrees)
  # Read the linked worktree's pointer as data, then resolve HEAD from the guarded
  # repository. Running Git in the worker directory could load unrelated Git config.
  gitfile=$source_worktree/.git
  [[ -f $gitfile && ! -L $gitfile ]] || fail preflight "$source_worktree is not a linked worktree"
  IFS= read -r pointer <"$gitfile" || fail preflight "cannot read $gitfile"
  admin=${pointer#gitdir: "$worktree_admin"/}
  if [[ $admin == "$pointer" || $admin == */* || -z $admin ]] ||
    ! git check-ref-format "refs/heads/worktree/$admin"; then
    fail preflight "$source_worktree is not linked to $repo"
  fi
  admin_dir=$worktree_admin/$admin
  [[ -d $admin_dir && ! -L $admin_dir && -f $admin_dir/HEAD && ! -L $admin_dir/HEAD &&
    -f $admin_dir/gitdir && ! -L $admin_dir/gitdir &&
    $(<"$admin_dir/gitdir") == "$gitfile" ]] || fail preflight "$source_worktree is not registered in $repo"
  branch=worktree/$admin
  source_ref=worktrees/$admin/HEAD
fi
branch_sha=$(git -C "$repo" rev-parse --verify --quiet "$source_ref^{commit}") ||
  fail preflight "cannot resolve $source_ref to a commit"
if [[ $branch_sha != "$expected_sha" ]]; then
  fail preflight "expected reviewed commit $expected_sha, found $branch_sha in ${source_worktree:-$source_ref}"
fi
log=$log_dir/$(date +%Y%m%dT%H%M%S)-${branch//\//_}.log
: >"$log"
main_old=$(git -C "$repo" rev-parse --verify --quiet 'refs/heads/main^{commit}') ||
  fail preflight 'no local main'

if [[ -z $dry_run ]]; then
  # Sandboxes can't prune: deleting a ref rewrites packed-refs, which they only read.
  say "fetching origin"
  git -C "$repo" fetch --quiet --prune origin >>"$log" 2>&1 || fail preflight 'git fetch --prune origin failed'
  remote_main=$(git -C "$repo" rev-parse refs/remotes/origin/main)
  # A local main that differs from origin/main holds commits nobody pushed, possibly a sandbox's.
  [[ $remote_main == "$main_old" ]] ||
    fail preflight "local main ($main_old) is not origin/main ($remote_main); reconcile them first"
fi

if git -C "$repo" merge-base --is-ancestor "$branch_sha" "$main_old"; then
  fail preflight "$branch is already in main"
fi
behind=$(git -C "$repo" rev-list --count "$branch_sha..$main_old")
say "$branch at ${branch_sha:0:12}, main at ${main_old:0:12}, branch is $behind commit(s) behind main"

# A clone outside every sandbox mount: a linked worktree's admin directory would sit in
# .git/worktrees, which sandboxes write. Fetching also checks every object's hash.
wt=$(mktemp -d "${TMPDIR:-/tmp}/nix-land.XXXXXX")
# Import the reviewed object ID, not the ref a sandbox could move meanwhile, and create the
# landing branch only inside the host-owned temporary clone.
{
  git init --quiet --template= "$wt" &&
    git -C "$wt" fetch --quiet --no-tags "$repo" "refs/heads/main:refs/land/main" "$branch_sha:refs/land/branch"
} >>"$log" 2>&1 || fail preflight 'cannot create the temporary clone'
[[ $(git -C "$wt" rev-parse refs/land/main) == "$main_old" && $(git -C "$wt" rev-parse refs/land/branch) == "$branch_sha" ]] ||
  fail preflight 'main or the branch moved while cloning; run nix-land again'
git -C "$wt" branch -- "$branch" "$branch_sha" >>"$log" 2>&1 || fail preflight 'cannot create the landing branch'
git -C "$wt" switch --quiet --detach "$main_old" >>"$log" 2>&1 || fail preflight 'cannot check out main in the clone'
cd "$wt" || fail preflight "cannot enter $wt"

say "merging $branch into main"
if ! git merge --no-edit "$branch_sha" -m "Merge branch '$branch'" >>"$log" 2>&1; then
  conflicts=$(git diff --name-only --diff-filter=U | head -n 10 | paste -sd, -)
  git merge --abort >/dev/null 2>&1 || true
  if [[ -n $conflicts ]]; then
    fail merge "$branch is $behind commit(s) behind main and conflicts with it in: $conflicts; rebase it on main"
  fi
  fail merge "git merge failed; see the log"
fi
merged=$(git rev-parse HEAD)

mapfile -t rust_files < <(git diff --name-only --diff-filter=d "$main_old" "$merged" -- '*.rs' '*Cargo.toml' '*Cargo.lock')
manifests=()
for file in "${rust_files[@]}"; do
  # rust-lints' own Dylint crates build on a pinned nightly; its flake checks cover them.
  [[ $file == pkgs/rust-lints/* ]] && continue
  dir=$(dirname "$file")
  while [[ $dir != . && ! -f $dir/Cargo.toml ]]; do dir=$(dirname "$dir"); done
  [[ -f $dir/Cargo.toml ]] || continue
  # The workspace root is the nearest ancestor manifest with a [workspace] table; cargo itself
  # doesn't run on the host.
  manifest=$dir/Cargo.toml
  up=$dir
  while [[ $up != . ]]; do
    up=$(dirname "$up")
    if [[ -f $up/Cargo.toml ]] && grep -q '^\[workspace\]' "$up/Cargo.toml"; then
      manifest=$up/Cargo.toml
    fi
  done
  manifest=${manifest#./}
  [[ " ${manifests[*]} " == *" $manifest "* ]] || manifests+=("$manifest")
done
for manifest in "${manifests[@]}"; do
  say "rust-lints on $manifest, in a Nix build"
  [[ -f $(dirname "$manifest")/Cargo.lock ]] || fail rust-lints "$manifest has no Cargo.lock next to it to vendor its crates from"
  report=$(nix build --impure --no-link --print-out-paths --print-build-logs -f "$NIX_LAND_LINT" \
    --argstr src "$wt" --argstr rev "$merged" --argstr manifest "$manifest" 2>>"$log") ||
    fail rust-lints "could not run rust-lints for $manifest in a Nix build: $(grep -m1 -E '^error' "$log" | cut -c1-200)"
  cat "$report/log" >>"$log"
  lint_status=$(<"$report/status")
  case $lint_status in
    0) ;;
    1) fail rust-lints "lint findings in $manifest (report: $report/report.json)" ;;
    *) fail rust-lints "$manifest failed to build or a lint tool failed (exit $lint_status): $(grep -m1 -E '^error' "$report/log" | cut -c1-200)" ;;
  esac
done
((${#manifests[@]})) || say 'no changed Rust'

# Names of the derivations whose own builder failed, not those that only lost a dependency.
failed_builds() {
  LC_ALL=C awk -v q="'" '
    (i = index($0, "Cannot build " q)) { split(substr($0, i + 14), f, q); drv = f[1]; next }
    drv != "" && /^ *Reason: builder failed/ { print drv }
    { drv = "" }
    index($0, "error: builder for " q) == 1 { split($0, f, q); print f[2] }
  ' "$1" | sed -E 's|^.*/[0-9a-z]{32}-||; s|\.drv$||' | sort -u
}

# A VM test that hit its driver's globalTimeout or a step's timeout, or orca-ade's vitest stage failing on the
# timeouts and closed-journal errors that a loaded machine produces.
known_flake() {
  local name=$1 check_log=$2
  case $name in
    vm-test-run-*)
      LC_ALL=C awk -v p="$name> " 'index($0, p) == 1 && (index($0, "timeout reached; test terminating") || index($0, "action timed out after")) { found = 1 }
        END { exit !found }' "$check_log"
      ;;
    orca-ade-*)
      # A flake only when every error in vitest's failures sections is a load timeout or teardown.
      LC_ALL=C awk '/^orca-ade> .*Failed (Tests|Suites) [0-9]/ { failures = 1 }
        !failures { next }
        /^orca-ade> (Error: (Test|Hook) timed out in|Error: agent session host teardown phase did not finish|AgentSessionJournalError: (journal SQL reader is closed|queued delivery was cancelled))/ { found = 1; next }
        /^orca-ade> [A-Za-z]*Error[:[]/ || /AssertionError/ { other = 1 }
        END { exit !(found && !other) }' "$check_log"
      ;;
    *) return 1 ;;
  esac
}

# No --keep-going: the first failed build stops the check, so a broken landing gives the lock
# back instead of building everything else first.
check_log=$(mktemp "${TMPDIR:-/tmp}/nix-land-check.XXXXXX") || fail flake-check 'cannot create a temporary log'
retried=''
for attempt in 1 2; do
  say "nix flake check, attempt $attempt (log: $log)"
  echo "nix-land: nix flake check, attempt $attempt" >>"$log"
  if nix flake check --print-build-logs >"$check_log" 2>&1; then
    cat "$check_log" >>"$log"
    break
  fi
  cat "$check_log" >>"$log"
  mapfile -t failed < <(failed_builds "$check_log")
  if ((${#failed[@]})); then
    summary="failed builds: $(printf '%s\n' "${failed[@]}" | paste -sd, - | sed 's/,/, /g')"
  else
    summary="no build failed; $(grep -m1 -E '^error: .' "$check_log" | cut -c1-200 || true)"
  fi
  grep -E '^error: (Cannot build|builder for)|^ *Reason: builder|timeout reached; test terminating|^[^ ]+>  FAIL |^[^ ]+> Error: (Test|Hook) timed out' "$check_log" |
    head -n 40 >&2 || true
  flaky=$((${#failed[@]} > 0))
  for name in "${failed[@]}"; do
    known_flake "$name" "$check_log" || flaky=0
  done
  if ((attempt == 1 && flaky)); then
    say "only known flakes failed (${failed[*]}); retrying the flake check once"
    retried=${failed[*]}
    continue
  fi
  fail flake-check "nix flake check failed${retried:+ on its retry after known flakes in $retried}: $summary"
done
if [[ -n $retried ]]; then
  say "nix flake check passed on its retry, after known flakes in: $retried"
fi

if [[ -n $dry_run ]]; then
  say "dry run: not pushing $merged"
  echo "CHECKED $merged"
  exit 0
fi

[[ $(git rev-parse HEAD) == "$merged" ]] || fail flake-check "the clone's HEAD moved during the checks; it is no longer $merged"

main_wt=$(git -C "$repo" worktree list --porcelain | awk '/^worktree /{w=substr($0,10)} $0=="branch refs/heads/main"{print w}')
# Any other worktree's path comes from an admin file a sandbox can write.
if [[ -n $main_wt && $main_wt != "$repo" ]]; then
  fail update-main "main is checked out in $main_wt, not $repo"
fi
if [[ -n $main_wt && -n $(git -C "$main_wt" status --porcelain --untracked-files=no) ]]; then
  fail update-main "main is checked out with uncommitted changes in $main_wt"
fi
[[ $(git -C "$repo" rev-parse refs/heads/main) == "$main_old" ]] || fail update-main 'local main moved during the checks; run nix-land again'

git -C "$repo" config --get hook.betterleaks-push-gate.event >/dev/null ||
  fail push 'the Betterleaks push gate is not configured for this git'

origin=$(git -C "$repo" remote get-url --push origin) || fail push 'no origin remote'
say "pushing $merged to origin/main"
git push "$origin" "$merged:refs/heads/main" >>"$log" 2>&1 ||
  fail push "git push was refused (Betterleaks or the remote); see the log"
{
  git -C "$wt" update-ref refs/heads/main "$merged" &&
    git -C "$repo" fetch --quiet --no-tags "$wt" refs/heads/main &&
    [[ $(git -C "$repo" rev-parse FETCH_HEAD) == "$merged" ]]
} >>"$log" 2>&1 || fail update-main "pushed $merged, but cannot fetch it into $repo"

if [[ -n $main_wt ]]; then
  [[ $(git -C "$repo" rev-parse refs/heads/main) == "$main_old" ]] ||
    fail update-main "pushed $merged, but local main moved during the push"
  git -C "$main_wt" merge --ff-only --quiet "$merged" >>"$log" 2>&1 ||
    fail update-main "pushed $merged, but cannot fast-forward main in $main_wt"
else
  git -C "$repo" update-ref -m "nix-land: merge $branch" refs/heads/main "$merged" "$main_old" ||
    fail update-main "pushed $merged, but local main moved during the landing"
fi

[[ $(git -C "$repo" rev-parse refs/heads/main) == "$merged" ]] ||
  fail update-main "main is not $merged after the update; something else moved it"

if [[ -z $switch ]]; then
  echo "LANDED $merged"
  exit 0
fi

# The switch request names this commit, and the service refuses it unless it is
# still main's head; the report must then name exactly this commit too.
[[ $(git -C "$repo" rev-parse refs/heads/main) == "$merged" ]] ||
  fail switch "main moved past $merged before the switch; nothing was switched"
say 'host-switch'
switch_out=$(host-switch --expect "$merged" 2>&1) || {
  printf '%s\n' "$switch_out" >>"$log"
  fail switch "host-switch failed for $merged: ${switch_out##*$'\n'}"
}
printf '%s\n' "$switch_out" >>"$log"
grep -qxF "host-switch: switched to $merged" <<<"$switch_out" ||
  fail switch "host-switch did not report switching $merged: ${switch_out##*$'\n'}"

if [[ -n $refresh ]]; then
  # The switch has just installed the refresh that knows the new sandbox image.
  refresher=/run/current-system/sw/bin/bot-sandbox-refresh
  [[ -x $refresher ]] || refresher=bot-sandbox-refresh
  "$refresher" >&2 || say 'bot-sandbox-refresh reported a problem; the landing itself succeeded'
fi

echo "LANDED $merged"
