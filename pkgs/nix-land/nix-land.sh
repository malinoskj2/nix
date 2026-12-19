# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: nix-land [--dry-run] [--no-switch] [--no-refresh] <branch|--from-worktree PATH> --expect SHA

Merge the pinned commit SHA of <branch> into main of the nix repository in a
temporary clone, check it and run rust-lints on any Rust the branch changes, push main
(through the Betterleaks push gate), move the local main, run host-switch and
then bot-sandbox-refresh. It prunes stale remote-tracking refs, which sandboxes can't. Local main must equal origin/main, and the repository
must pass git-repo-guard; git runs without the repository's hooks or fsmonitor.

One pure evaluation validates the pinned flake's lock, output structure, and local
packages, shells, apps and formatter without evaluating any host or check. One build
runs the non-host checks together, then home builds separately. Builds use up to ~90%
of CPUs (minimum four cores), scaled to live memory headroom, and retry once with
--max-jobs 1 --cores 4 on OOM. Steps run only while MemAvailable and the room under
agent.slice's and agent-nix.slice's memory limits are each at least 16 GiB and the
room under nix-daemon.service's is at least 8 GiB (it waits up to NIX_LAND_MEMORY_WAIT
seconds, 1800 by default, then fails at stage memory). The first failure stops the
landing. When the only failures are known orca-ade test flakes under load, the batch
runs once more, once per landing.

  --dry-run     merge and check only; push, main, switch and refresh are skipped
  --no-switch   stop after pushing and moving main
  --no-refresh  skip restarting idle bots' sandboxes after the switch
  --from-worktree PATH  land the committed HEAD of a linked nix worktree, including a detached HEAD
  --expect SHA         the full commit ID; required, and the branch or worktree HEAD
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
# Sandboxes can move branches, so only the pinned commit lands.
if [[ -z $expected_sha ]]; then
  echo 'FAILED usage --expect SHA is required: pass the full commit ID'
  exit 2
fi

# The push gate's bypass belongs to the human; never inherit it.
unset BETTERLEAKS_PUSH_BYPASS
export GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1

# Sandboxes write objects, branches and worktree admin directories into the repository, so no
# hook, fsmonitor or other repository-controlled program runs here. The push gate is a global
# config hook, which core.hooksPath leaves alone. Housekeeping never starts, since it would run
# gc.recentObjectsHook.
git() {
  command git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true \
    -c gc.auto=0 -c maintenance.auto=false "$@"
}

wt='' step_log='' step_out='' prepare_ref=''
cleanup() {
  local file
  for file in "$step_log" "$step_out"; do
    [[ -n $file ]] && rm -f -- "$file"
  done
  if [[ -n $wt && -d $wt ]]; then
    chmod -R u+w -- "$wt" 2>/dev/null || true
    rm -rf -- "$wt"
  fi
  if [[ -n $prepare_ref ]]; then
    git -C "$repo" update-ref -d "$prepare_ref" "$merged" 2>/dev/null || true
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

# shellcheck disable=SC2034
meminfo=${NIX_LAND_MEMINFO:-/proc/meminfo}
# shellcheck disable=SC2034
cgroup_root=${NIX_LAND_CGROUP_ROOT:-/sys/fs/cgroup}
memory_wait=${NIX_LAND_MEMORY_WAIT:-1800}
memory_poll=30
[[ $memory_wait =~ ^[0-9]+$ ]] || fail usage 'NIX_LAND_MEMORY_WAIT must be a number of seconds'
memory_gate() {
  local what=$1 waited=0
  while :; do
    # shellcheck disable=SC2154
    read_memory || fail memory "$short before $what"
    [[ -z $short ]] && return 0
    if ((waited >= memory_wait)); then
      fail memory "$short before $what after waiting ${waited}s"
    fi
    say "waiting for memory before $what ($short now)"
    sleep "$memory_poll"
    waited=$((waited + memory_poll))
  done
}

# Keep the conservative profile across a subsequent vitest retry of the same step.
conservative=''
build_step() {
  local what=$1 job_limit=$2 before
  shift 2
  while :; do
    memory_gate "$what"
    build_budget "$job_limit" "${NIX_LAND_NPROC:-}"
    # shellcheck disable=SC2154
    if [[ -n $conservative ]]; then jobs=1 cores=4; fi
    say "$what (--max-jobs $jobs --cores $cores)"
    echo "nix-land: $what --max-jobs $jobs --cores $cores" >>"$log"
    before=''
    if ((jobs > 1 || cores > 4)); then before=$(oom_count); fi
    if nix build --max-jobs "$jobs" --cores "$cores" "$@" >"$step_out" 2>"$step_log"; then
      cat "$step_log" >>"$log"
      return 0
    fi
    cat "$step_log" >>"$log"
    if ((jobs == 1 && cores == 4)) || ! hit_memory_limit "$before" "$step_log"; then
      return 1
    fi
    say "$what hit memory limits; retrying with --max-jobs 1 --cores 4"
    echo "nix-land: $what hit memory limits; retrying with --max-jobs 1 --cores 4" >>"$log"
    conservative=1
  done
}

# The first error a step wrote, from its own log rather than the landing's whole log.
first_error() { grep -m1 -E '^(error|✘  )' "$step_log" | cut -c1-200 || true; }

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
  fail preflight "expected pinned commit $expected_sha, found $branch_sha in ${source_worktree:-$source_ref}"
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
# Import the pinned object ID, which remains fixed if the branch moves, and create the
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
step_log=$(mktemp "${TMPDIR:-/tmp}/nix-land-step.XXXXXX") || fail preflight 'cannot create a temporary log'
step_out=$(mktemp "${TMPDIR:-/tmp}/nix-land-out.XXXXXX") || fail preflight 'cannot create a temporary file'
for manifest in "${manifests[@]}"; do
  conservative=''
  say "rust-lints on $manifest, in a Nix build"
  [[ -f $(dirname "$manifest")/Cargo.lock ]] || fail rust-lints "$manifest has no Cargo.lock next to it to vendor its crates from"
  if ! build_step "rust-lints on $manifest" 1 --impure --no-link --print-out-paths --print-build-logs -f "$NIX_LAND_LINT" \
    --argstr src "$wt" --argstr rev "$merged" --argstr manifest "$manifest"; then
    fail rust-lints "could not run rust-lints for $manifest in a Nix build: $(first_error)"
  fi
  report=$(<"$step_out")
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
# Handles both Nix's and iets's build failure formats (status 10 is DependencyFailed).
failed_builds() {
  LC_ALL=C awk -v q="'" '
    (i = index($0, "Cannot build " q)) {
      if (match($0, /\(status [0-9]+:/)) {
        code = substr($0, RSTART + 8, RLENGTH - 9)
        if (code != "10") {
          split(substr($0, i + 14), f, q)
          print f[1]
        }
        drv = ""
        next
      }
      split(substr($0, i + 14), f, q)
      drv = f[1]
      next
    }
    drv != "" && /^ *Reason: builder failed/ { print drv }
    { drv = "" }
    index($0, "error: builder for " q) == 1 { split($0, f, q); print f[2] }
    index($0, "builder for " q) && match($0, /\(status [0-9]+:/) {
      code = substr($0, RSTART + 8, RLENGTH - 9)
      if (code != "10") {
        i = index($0, "builder for " q)
        split(substr($0, i + 13), f, q)
        print f[1]
      }
    }
  ' "$1" | sed -E 's|^.*/[0-9a-z]{32}-||; s|\.drv$||' | sort -u
}

# Recognize timeouts and closed-journal errors in orca-ade's vitest failures under load.
known_flake() {
  local name=$1 check_log=$2
  case $name in
    orca-ade-*)
      # A flake only when every error in vitest's failures sections is a load timeout or teardown.
      LC_ALL=C awk '/^orca-ade[^ >]*> .*Failed (Tests|Suites) [0-9]/ { failures = 1 }
        !failures { next }
        /^orca-ade[^ >]*> (Error: (Test|Hook) timed out in|Error: agent session host teardown phase did not finish|AgentSessionJournalError: (journal SQL reader is closed|queued delivery was cancelled))/ { found = 1; next }
        /^orca-ade[^ >]*> [A-Za-z]*Error[:[]/ || /AssertionError/ { other = 1 }
        END { exit !(found && !other) }' "$check_log"
      ;;
    *) return 1 ;;
  esac
}

[[ $wt =~ ^[A-Za-z0-9/._-]+$ ]] || fail flake-check "the temporary clone's path $wt has characters nix-land won't quote"
flake="git+file://$wt?rev=$merged"
# Runs in this shell, not a command substitution, so its failure ends the landing; the output
# goes to $step_out.
step() {
  local what=$1
  shift
  memory_gate "$what"
  echo "nix-land: $what" >>"$log"
  if nix "$@" >"$step_out" 2>"$step_log"; then
    cat "$step_log" >>"$log"
  else
    cat "$step_log" >>"$log"
    fail flake-check "$what failed: $(first_error)"
  fi
}

step 'reading the local system' config show system
system=$(<"$step_out")
[[ $system =~ ^[a-z0-9_]+-[a-z0-9_]+$ ]] || fail flake-check "unexpected local system $system"

# Pure evaluation cannot import even a store path, so the packaged expression goes in as text,
# and the listing reads nothing but the pinned flake and its locked inputs. Keeping
# --no-update-lock-file here verifies flake.lock is complete before any build runs (under iets
# this single call falls back to real Nix; subsequent builds omit the flag so iets runs them).
listing=$(<"$NIX_LAND_STRUCTURE") || fail flake-check "cannot read $NIX_LAND_STRUCTURE"
say "evaluating flake structure and outputs for $system"
step "evaluating flake structure and outputs" eval --json --pure-eval --no-update-lock-file \
  --expr "($listing"$'\n'") { flake = \"$flake\"; system = \"$system\"; }"
structure=$(<"$step_out")
printf '%s\n' "$structure" >>"$log"
jq -e '([.problems, .checks, .packages, .devShells, .apps, .hosts] | all(type == "array" and all(type == "string")))
  and (.formatter | type == "boolean")' <<<"$structure" >/dev/null 2>&1 || fail flake-check "the flake's output listing is incomplete"
names() { jq -r --arg kind "$1" '.[$kind][]' <<<"$structure"; }
mapfile -t problems < <(names problems)
((${#problems[@]} == 0)) || fail flake-check "flake structure: $(printf '%s; ' "${problems[@]}" | sed 's/; $//')"
mapfile -t checks < <(names checks)
mapfile -t hosts < <(names hosts)
has_check() { [[ " ${checks[*]} " == *" $1 "* ]]; }
# A listing that lost its checks would pass everything; nix-land's own check is always there.
has_check nix-land || fail flake-check "checks.$system.nix-land is missing, so the flake's checks were not found"
has_check host-home && [[ " ${hosts[*]} " == *" home "* ]] ||
  fail flake-check "nixosConfigurations.home and checks.$system.host-home are required"

# Only checks named host-NAME for a declared host are host builds. This keeps
# host-switch and host-check-mapping in the ordinary check sequence.
declare -A host_check=()
for host in "${hosts[@]}"; do
  host_check["host-$host"]=1
done
targets=()
for name in "${checks[@]}"; do
  [[ -n ${host_check[$name]-} ]] || targets+=("$flake#checks.$system.$name")
done
# flake.lock was already verified for this immutable commit above; omitting --no-update-lock-file
# lets iets execute these builds natively (and iets refuses incomplete/stale lock files itself).
build_flags=(--no-link --print-build-logs --pure-eval)
retried=''
conservative=''
batch_jobs=4
say "building ${#targets[@]} non-host checks"
while ! build_step "non-host checks" "$batch_jobs" "${build_flags[@]}" "${targets[@]}"; do
  mapfile -t failed < <(failed_builds "$step_log")
  if ((${#failed[@]})); then
    summary="failed builds: $(printf '%s\n' "${failed[@]}" | paste -sd, - | sed 's/,/, /g')"
  else
    summary="no build failed; $(first_error)"
  fi
  grep -E '^error: (Cannot build|builder for)|^ *Reason: builder|^✘  |^[^ ]+>  FAIL |^[^ ]+> Error: (Test|Hook) timed out' "$step_log" |
    head -n 40 >&2 || true
  if [[ -n $retried ]]; then
    fail flake-check "non-host checks failed on retry after known flakes in $retried: $summary"
  fi
  ((${#failed[@]})) || fail flake-check "$summary"
  for failed_name in "${failed[@]}"; do
    known_flake "$failed_name" "$step_log" || fail flake-check "$summary"
  done
  retried=${failed[*]}
  batch_jobs=1
  say "only known flakes failed ($retried); retrying non-host checks once"
done
[[ -z $retried ]] || say "non-host checks passed on retry after known flakes in $retried"

conservative=''
prepared=''
if [[ -z $dry_run && -n $switch ]] && host-switch --supports-prepare >/dev/null 2>&1; then
  # Import just the checked commit into a fixed ref the system service can read.
  # The service pins the revision itself and returns a request ID, never a store path.
  prepare_ref=refs/nix-land/prepare
  git -C "$repo" fetch --quiet --no-tags --no-write-fetch-head "$wt" "+$merged:$prepare_ref" >>"$log" 2>&1 ||
    fail flake-check "cannot import $merged for the home build"
  memory_gate "building home"
  say "preparing home at $merged"
  if ! host-switch --prepare "$merged" >"$step_out" 2>"$step_log"; then
    cat "$step_out" "$step_log" >>"$log"
    fail flake-check "home preparation failed for $merged: $(tail -n 1 "$step_log")"
  fi
  cat "$step_out" "$step_log" >>"$log"
  prepared=$(<"$step_out")
  [[ $prepared =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] ||
    fail flake-check "host-switch did not return a preparation ID for $merged"
else
  say "building checks.$system.host-home"
  build_step "checks.$system.host-home" 1 "${build_flags[@]}" "$flake#checks.$system.host-home" ||
    fail flake-check "checks.$system.host-home failed: $(first_error)"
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
switch_args=(--expect "$merged")
if [[ -n $prepared ]]; then
  switch_args=(--activate-prepared "$merged" "$prepared")
else
  memory_gate "building home with the installed host-switch"
fi
switch_out=$(host-switch "${switch_args[@]}" 2>&1) || {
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
