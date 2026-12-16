# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: nix-land [--dry-run] [--no-switch] [--no-refresh] <branch|--from-worktree PATH> --expect SHA

Merge the pinned commit SHA of <branch> into main of the nix repository in a
temporary clone, check it one target at a time and run rust-lints on any Rust the branch changes, push main
(through the Betterleaks push gate), move the local main, run host-switch and
then bot-sandbox-refresh. It prunes stale remote-tracking refs, which sandboxes can't. Local main must equal origin/main, and the repository
must pass git-repo-guard; git runs without the repository's hooks or fsmonitor.

The checks replace `nix flake check`, which evaluated every host and check at once: one
pure evaluation of the pinned merge lists the flake's outputs and checks their structure.
Then each package, shell, app and formatter of this system is evaluated, each non-host
check is built, and home is built last, each in its own Nix command with --max-jobs 1 and
--cores 4, and only while MemAvailable and the room under agent.slice's and
agent-nix.slice's memory limits are each at least 16 GiB and the room under
nix-daemon.service's is at least 8 GiB (it waits up to NIX_LAND_MEMORY_WAIT seconds, 1800
by default, then fails at stage memory). The first failure stops the landing. When the only
failures are known orca-ade test flakes under load, that check runs once more, once per landing.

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

# Under iets's classic mode, run the real Nix behind it: the checks gate on what the daemon's Nix
# evaluates, not on iets's divergences.
export IETS_NIX_FALLBACK=always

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

wt='' check_log='' step_log='' step_out='' prepare_ref=''
cleanup() {
  local file
  for file in "$check_log" "$step_log" "$step_out"; do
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

# Every evaluation and build runs alone, one target per command and one build job at a time,
# and only while the machine and every capped cgroup a build runs under have room: home ran out
# of memory once with several hosts and every check in flight together. Builds run in
# nix-daemon's cgroup, not this process's, so the limits nix-land can set on a build are its job
# and core counts. With one job on 4 cores a derivation runs at most 4 compilers, about 8 GiB at
# the heaviest C++ or Rust units; the core count is pinned here so a change to the daemon's
# default can't widen it.
min_available_kib=$((16 * 1024 * 1024))
derivation_kib=$((8 * 1024 * 1024))
build_cores=4
meminfo=${NIX_LAND_MEMINFO:-/proc/meminfo}
cgroup_root=${NIX_LAND_CGROUP_ROOT:-/sys/fs/cgroup}
# From nix-daemon.service, which every build shares with other agents' builds, up to agent.slice,
# which also holds the sandboxes: the daemon needs room for one derivation, each slice above it
# the 16 GiB floor.
cgroup_levels=(
  "agent.slice/agent-nix.slice/nix-daemon.service $derivation_kib"
  "agent.slice/agent-nix.slice $min_available_kib"
  "agent.slice $min_available_kib"
)
declare -A cgroup_absent_said=()
memory_wait=${NIX_LAND_MEMORY_WAIT:-1800}
memory_poll=30
[[ $memory_wait =~ ^[0-9]+$ ]] || fail usage 'NIX_LAND_MEMORY_WAIT must be a number of seconds'
# Room under a cgroup's limit: the lower of memory.high and memory.max that is set, less memory.current, plus
# the inactive page cache it can reclaim. Prints nothing for an uncapped cgroup.
cgroup_headroom_kib() {
  local dir=$1 high max limit current inactive
  high=$(<"$dir/memory.high") || return 1
  max=$(<"$dir/memory.max") || return 1
  [[ ($high == max || $high =~ ^[0-9]+$) && ($max == max || $max =~ ^[0-9]+$) ]] || return 1
  limit=$high
  [[ $limit == max || ($max != max && $max -lt $limit) ]] && limit=$max
  [[ $limit == max ]] && return 0
  current=$(<"$dir/memory.current") || return 1
  inactive=$(awk '$1 == "inactive_file" && $2 ~ /^[0-9]+$/ { print $2; found = 1; exit } END { exit !found }' "$dir/memory.stat" 2>/dev/null) || return 1
  [[ $limit =~ ^[0-9]+$ && $current =~ ^[0-9]+$ ]] || return 1
  echo $(((limit - current + inactive) / 1024))
}
memory_gate() {
  local what=$1 waited=0 available level path need headroom short
  while :; do
    available=$(awk '$1 == "MemAvailable:" && $2 ~ /^[0-9]+$/ { print $2; found = 1; exit } END { exit !found }' "$meminfo" 2>/dev/null) ||
      fail memory "cannot read MemAvailable from $meminfo before $what"
    short=''
    ((available >= min_available_kib)) || short="only $((available / 1048576)) GiB available"
    for level in "${cgroup_levels[@]}"; do
      path=${level% *} need=${level##* }
      if [[ ! -d $cgroup_root/$path ]]; then
        if [[ -z ${cgroup_absent_said[$path]:-} ]]; then
          say "no cgroup $path; its memory limit is not checked"
          cgroup_absent_said[$path]=1
        fi
        continue
      fi
      headroom=$(cgroup_headroom_kib "$cgroup_root/$path" 2>/dev/null) ||
        fail memory "cannot read the memory of ${path##*/} from $cgroup_root/$path before $what"
      if [[ -n $headroom ]] && ((headroom < need)); then
        ((headroom < 0)) && headroom=0
        short="${short:+$short and }only $((headroom / 1048576)) GiB left under ${path##*/}'s limit, which needs $((need / 1048576))"
      fi
    done
    [[ -z $short ]] && return 0
    if ((waited >= memory_wait)); then
      fail memory "$short before $what after waiting ${waited}s"
    fi
    say "waiting for memory before $what ($short now)"
    sleep "$memory_poll"
    waited=$((waited + memory_poll))
  done
}

nix_one() {
  local command=$1
  shift
  nix "$command" --max-jobs 1 --cores "$build_cores" "$@"
}

# The first error a step wrote, from its own log rather than the landing's whole log.
first_error() { grep -m1 -E '^error' "$step_log" | cut -c1-200 || true; }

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
  say "rust-lints on $manifest, in a Nix build"
  [[ -f $(dirname "$manifest")/Cargo.lock ]] || fail rust-lints "$manifest has no Cargo.lock next to it to vendor its crates from"
  memory_gate "rust-lints on $manifest"
  if ! report=$(nix_one build --impure --no-link --print-out-paths --print-build-logs -f "$NIX_LAND_LINT" \
    --argstr src "$wt" --argstr rev "$merged" --argstr manifest "$manifest" 2>"$step_log"); then
    cat "$step_log" >>"$log"
    fail rust-lints "could not run rust-lints for $manifest in a Nix build: $(first_error)"
  fi
  cat "$step_log" "$report/log" >>"$log"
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

# Recognize timeouts and closed-journal errors in orca-ade's vitest failures under load.
known_flake() {
  local name=$1 check_log=$2
  case $name in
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

# Every Nix command below names one target of the merged commit itself, so nothing evaluates
# all checks or more than one host at once, as nix flake check did.
[[ $wt =~ ^[A-Za-z0-9/._-]+$ ]] || fail flake-check "the temporary clone's path $wt has characters nix-land won't quote"
flake="git+file://$wt?rev=$merged"
# Runs in this shell, not a command substitution, so its failure ends the landing; the output
# goes to $step_out.
step() {
  local what=$1
  shift
  memory_gate "$what"
  echo "nix-land: $what" >>"$log"
  if nix_one "$@" >"$step_out" 2>"$step_log"; then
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
# and the listing reads nothing but the pinned flake and its locked inputs.
listing=$(<"$NIX_LAND_STRUCTURE") || fail flake-check "cannot read $NIX_LAND_STRUCTURE"
say "listing the flake's outputs for $system"
step "listing the flake's outputs" eval --json --pure-eval --no-update-lock-file \
  --expr "($listing"$'\n'") { flake = \"$flake\"; system = \"$system\"; }"
structure=$(<"$step_out")
printf '%s\n' "$structure" >>"$log"
jq -e '([.problems, .checks, .packages, .devShells, .apps, .hosts] | all(type == "array" and all(type == "string")))
  and (.formatter | type == "boolean")' <<<"$structure" >/dev/null 2>&1 || fail flake-check "the flake's output listing is incomplete"
names() { jq -r --arg kind "$1" '.[$kind][]' <<<"$structure"; }
mapfile -t problems < <(names problems)
((${#problems[@]} == 0)) || fail flake-check "flake structure: $(printf '%s; ' "${problems[@]}" | sed 's/; $//')"
mapfile -t checks < <(names checks)
mapfile -t packages < <(names packages)
mapfile -t dev_shells < <(names devShells)
mapfile -t apps < <(names apps)
mapfile -t hosts < <(names hosts)
has_check() { [[ " ${checks[*]} " == *" $1 "* ]]; }
# A listing that lost its checks would pass everything; nix-land's own check is always there.
has_check nix-land || fail flake-check "checks.$system.nix-land is missing, so the flake's checks were not found"
has_check host-home && [[ " ${hosts[*]} " == *" home "* ]] ||
  fail flake-check "nixosConfigurations.home and checks.$system.host-home are required"

# Evaluate each package, shell, app and formatter of this system.
say "evaluating ${#packages[@]} package(s), ${#dev_shells[@]} shell(s) and ${#apps[@]} app(s), one at a time"
for name in "${packages[@]}"; do
  step "evaluating packages.$system.$name" eval --raw --pure-eval --no-update-lock-file "$flake#packages.$system.$name.drvPath"
done
for name in "${dev_shells[@]}"; do
  step "evaluating devShells.$system.$name" eval --raw --pure-eval --no-update-lock-file "$flake#devShells.$system.$name.drvPath"
done
for name in "${apps[@]}"; do
  step "evaluating apps.$system.$name" eval --raw --pure-eval --no-update-lock-file "$flake#apps.$system.$name" \
    --apply 'app: if app.type == "app" && builtins.isString app.program then "app" else "other"'
  [[ $(<"$step_out") == app ]] || fail flake-check "apps.$system.$name is not an app with a program"
done
if [[ $(jq -r .formatter <<<"$structure") == true ]]; then
  step "evaluating formatter.$system" eval --raw --pure-eval --no-update-lock-file "$flake#formatter.$system.drvPath"
fi
# Only checks named host-NAME for a declared host are host builds. This keeps
# host-switch and host-check-mapping in the ordinary check sequence.
declare -A host_check=()
for host in "${hosts[@]}"; do
  host_check["host-$host"]=1
done
ordered=()
for name in "${checks[@]}"; do
  [[ -n ${host_check[$name]-} ]] || ordered+=("$name")
done
check_log=$(mktemp "${TMPDIR:-/tmp}/nix-land-check.XXXXXX") || fail flake-check 'cannot create a temporary log'
retried='' retried_check=''
for name in "${ordered[@]}"; do
  attempt=1
  while :; do
    memory_gate "checks.$system.$name"
    say "building checks.$system.$name, attempt $attempt"
    echo "nix-land: checks.$system.$name, attempt $attempt" >>"$log"
    if nix_one build --no-link --print-build-logs --pure-eval --no-update-lock-file "$flake#checks.$system.$name" >"$check_log" 2>&1; then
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
    grep -E '^error: (Cannot build|builder for)|^ *Reason: builder|^[^ ]+>  FAIL |^[^ ]+> Error: (Test|Hook) timed out' "$check_log" |
      head -n 40 >&2 || true
    flaky=$((${#failed[@]} > 0))
    for failed_name in "${failed[@]}"; do
      known_flake "$failed_name" "$check_log" || flaky=0
    done
    # One retry per landing, as when the whole flake check ran once more.
    if [[ -z $retried ]] && ((flaky)); then
      say "only known flakes failed (${failed[*]}); retrying checks.$system.$name once"
      retried=${failed[*]} retried_check=$name attempt=2
      continue
    fi
    if [[ $name == "$retried_check" ]]; then
      fail flake-check "checks.$system.$name failed on its retry after known flakes in $retried: $summary"
    fi
    fail flake-check "checks.$system.$name failed: $summary"
  done
done
if [[ -n $retried ]]; then
  say "checks.$system.$retried_check passed on its retry, after known flakes in: $retried"
fi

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
  step "checks.$system.host-home" build --no-link --print-build-logs --pure-eval --no-update-lock-file \
    "$flake#checks.$system.host-home"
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
