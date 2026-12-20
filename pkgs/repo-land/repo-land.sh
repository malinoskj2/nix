# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: repo-land [options] <repo> <ref> --expect <reviewed-sha> [--test "<cmd>"]

Land the reviewed commits of <ref> on main of <repo>, one landing per
repository at a time. repo-land waits for the repository's landing queue,
fetches main from the remote into a private clone, rebases the commits
between main and <ref> onto it, refuses unless `git range-diff` shows every
reviewed patch unchanged, runs the test command and pushes main (through the
Betterleaks push gate) when the repository has the remote. The reviewed range
must be linear: merge commits are refused.

No local branch ever moves. The landing's objects go into <repo> as a new
pack and the landed commit into refs/repo-land/landed, by compare-and-swap;
repo-land then prints the `git merge --ff-only <sha>` that brings a local main
up to date. Without the remote, landings stack on refs/repo-land/landed until
the local main catches up. When the landing is already on the remote main, a
rerun only writes it into <repo> again.

Git never runs in <repo>, which sandboxes can rewrite at any time. Its config,
refs and objects are read with plain file operations (regular files only,
never through a symlink or blocking on a FIFO, no alternates, within size
bounds) into a private repository, and Git there rehashes every object. The
rebase, range-diff, test and checkout use no system or global config; the
fetch and push use the caller's, for credentials and the push gate. The
working tree is never read or written.

<repo> is the main checkout of a repository. <ref> is a local branch, a full
ref name, a full commit ID, or <remote>/<branch>, and must resolve to
<reviewed-sha>. The remote has one URL for fetch and push: a pushurl that
differs is refused. The nix repository, its clones and anything sharing its
history land with nix-land, never with repo-land.

  --expect SHA      the full reviewed commit ID (required)
  --test CMD        run CMD with bash in the rebased clone, with a minimal
                    environment (HOME, PATH, locale, proxies, REPO_LAND_REPO);
                    nonzero fails the landing, and its leftover processes are killed
  --onto BRANCH     the branch to land on (default main)
  --remote NAME     the remote to fetch and push (default origin); without it,
                    the landing stays local
  --wait SECONDS    how long to wait for the queue (default 3600)
  --dry-run         rebase, verify and test only; nothing is pushed or written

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

# Only what repo-land sets reaches Git: no repository, index, object directory or config
# from the caller's environment.
for name in "${!GIT_@}"; do
  unset "$name"
done
unset BETTERLEAKS_PUSH_BYPASS
export GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_LFS_SKIP_SMUDGE=1

# The caller's stdout and stderr, so a refusal inside a helper whose output goes to the log
# still ends with its FAILED line where the caller reads it.
exec 3>&1 4>&2
# Ref names, paths and commit subjects come from the sandbox: printable ASCII only, and short.
clean() {
  printf '%s' "$*" | LC_ALL=C tr -c '[:print:]' ' ' | head -c 1000 | sed 's/ *$//'
}
fail() {
  local stage=$1 message
  shift
  trap - ERR
  message=$(clean "$*")
  echo "repo-land: $stage failed: $message" >&4
  if [[ -n ${log:-} ]]; then
    echo "repo-land: log: $log" >&4
  fi
  echo "FAILED $stage $message" >&3
  exit 1
}
say() { echo "repo-land: $(clean "$*")" >&4; }

# Any command that fails unchecked still ends the landing with a FAILED line.
# shellcheck disable=SC2329 # run by a trap
on_err() {
  trap - ERR
  if [[ $BASHPID != "$$" ]]; then
    exit "$1"
  fi
  fail internal "line $3: $2 exited $1"
}
set -o errtrace
trap 'on_err "$?" "$BASH_COMMAND" "$LINENO"' ERR

work='' test_log='' test_pid=''
# shellcheck disable=SC2329 # run by a trap
cleanup() {
  if [[ -n $test_pid ]]; then
    kill -KILL -- "-$test_pid" 2>/dev/null || true
  fi
  if [[ -n $test_log ]]; then
    rm -f -- "$test_log"
  fi
  if [[ -n $work && -d $work ]]; then
    chmod -R u+w -- "$work" 2>/dev/null || true
    rm -rf -- "$work"
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# No hook, fsmonitor, submodule or housekeeping runs from any repository repo-land touches.
# The push gate is a global config hook, which core.hooksPath leaves alone.
git_safe=(-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true
  -c gc.auto=0 -c maintenance.auto=false -c submodule.recurse=false -c fetch.recurseSubmodules=false
  -c push.recurseSubmodules=no -c diff.ignoreSubmodules=all -c status.submoduleSummary=false)
user_name=$(git config --global --get user.name 2>/dev/null) || user_name='repo-land'
user_email=$(git config --global --get user.email 2>/dev/null) || user_email='repo-land@localhost'

work=$(mktemp -d "${TMPDIR:-/tmp}/repo-land.XXXXXX") || fail preflight 'cannot create a private directory'
private_home=$work/home stage=$work/stage wt=$work/clone pc=$work/push
mkdir -m 700 -- "$private_home"
# Private repositories only, with no system or global config, so nothing configured for the
# caller (such as a filter) runs on the landing's files.
lgit() {
  env HOME="$private_home" XDG_CONFIG_HOME="$private_home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git "${git_safe[@]}" -c user.name="$user_name" -c user.email="$user_email" "$@"
}
# The remote: the caller's config brings credentials, URL rewrites and the push gate.
ngit() {
  git "${git_safe[@]}" "$@"
}

url_host='[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?'
url_user='[A-Za-z0-9._][A-Za-z0-9._-]*'
url_re="^(https://([A-Za-z0-9._~+:-]+@)?$url_host(:[0-9]+)?/|ssh://($url_user@)?$url_host(:[0-9]+)?/|$url_user@$url_host:)"
# Only spellings normalize_url can compare: no escapes, queries, fragments, dot segments or
# control characters.
valid_url() {
  local path
  [[ $1 =~ $url_re ]] || return 1
  path=${1#"${BASH_REMATCH[0]}"}
  path=/${path#/}
  [[ $path != *[%?#\\[:space:][:cntrl:]]* && $path != *//* && ! $path =~ /\.\.?(/|$) ]]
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
  if [[ $host == ssh.github.com ]]; then
    host=github.com
  fi
  while [[ $path != "$old" ]]; do
    old=$path
    path=${path#/}
    path=${path%/}
    path=${path%.git}
  done
  printf '%s/%s\n' "$host" "$path"
}

# Sets values to every value of a key in config_entries, the parsed config.
values=()
config_values() {
  local entry
  values=()
  for entry in "${config_entries[@]}"; do
    if [[ $entry == "$1"$'\n'* ]]; then
      values+=("${entry#*$'\n'}")
    elif [[ $entry == "$1" ]]; then
      values+=('')
    fi
  done
}

repo=$(realpath -e -- "$repo") || fail preflight 'repository path does not exist'
git_dir=$repo/.git
nix_repo=$(realpath -m -- "${REPO_LAND_NIX_REPO:-/home/jesse/nix}")
if [[ $repo == "$nix_repo" || $repo -ef $nix_repo || (-e $nix_repo/.git && $git_dir -ef $nix_repo/.git) ]]; then
  fail preflight "$repo is the nix repository; it lands with nix-land"
fi
if [[ -L $git_dir || ! -d $git_dir ]]; then
  fail import "$git_dir is not a plain directory"
fi
lgit check-ref-format "refs/heads/$onto" || fail usage "--onto $onto is not a branch name"

# Reading the repository: the sandbox can swap any path for a symlink at any time, so each
# directory is entered and checked to be where it should be, after which relative names
# resolve inside it whatever is renamed.
enter() {
  local want=$git_dir${1:+/$1}
  cd -P -- "$want" 2>/dev/null || return 1
  [[ $(pwd -P) == "$want" ]]
}
# A regular file in the current directory, up to a size, never through a symlink and never
# blocking on a FIFO.
read_file() {
  local size
  [[ -f $1 && ! -L $1 ]] || return 1
  size=$(stat -c %s -- "$1") || return 1
  ((size <= $2)) || return 1
  dd if="$1" iflag=nofollow,nonblock,count_bytes count="$2" status=none
}
# A full ref's commit ID: exit 1 when it does not exist, 2 when it is a symlink, symbolic,
# unreadable or not an object ID.
read_ref() (
  dir=${1%/*} leaf=${1##*/}
  if enter "$dir"; then
    if [[ -L $leaf || (-e $leaf && ! -f $leaf) ]]; then
      exit 2
    fi
    if [[ -e $leaf ]]; then
      value=$(read_file "$leaf" 4096) || exit 2
      [[ $value =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || exit 2
      printf '%s\n' "$value"
      exit 0
    fi
  elif [[ -e $git_dir/$dir || -L $git_dir/$dir ]]; then
    exit 2
  fi
  enter '' || exit 2
  [[ -e packed-refs || -L packed-refs ]] || exit 1
  packed=$(read_file packed-refs $((256 << 20))) || exit 2
  value=$(awk -v ref="$1" '$2 == ref { print $1; exit }' <<<"$packed")
  [[ -n $value ]] || exit 1
  [[ $value =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || exit 2
  printf '%s\n' "$value"
)
# Sets ref_out to a full ref's commit ID, or to nothing when it does not exist.
ref_out=''
ref_value() {
  local status=0
  ref_out=$(read_ref "$1") || status=$?
  case $status in
    0) ;;
    1) ref_out='' ;;
    *) fail import "$1 in $repo is a symlink, a symbolic ref or unreadable" ;;
  esac
}

# Sandboxes write the repository, so the lock and logs stay in a private directory outside it.
id=$(stat -c '%d-%i' -- "$git_dir") || fail preflight "cannot stat $git_dir"
state=${XDG_STATE_HOME:-$HOME/.local/state}/repo-land
log_dir=$state/$(basename -- "$repo")-$id
if ! { install -d -m 700 -- "$state" "$log_dir" && chmod 700 -- "$state" "$log_dir"; }; then
  fail preflight "cannot create $log_dir"
fi
log=$log_dir/$(date +%Y%m%dT%H%M%S)-$$-${ref//\//_}.log
(umask 077 && : >"$log") || fail preflight "cannot create $log"

# The queue: one landing per repository, from reading it to writing the landing back.
lock=$state/$id.lock
(umask 077 && : >>"$lock") || fail queue "cannot create $lock"
exec 9<>"$lock" || fail queue "cannot open $lock"
if ! flock -n 9; then
  say "queued behind: $(head -c 300 "$lock" | tr '\n' ' ')"
  flock -w "$wait" 9 || fail queue "another landing still held $lock after ${wait}s"
fi
printf '%s pid %s since %s\n' "$ref" "$$" "$(date -Is)" >"$lock"

# The config, copied out and parsed, never evaluated.
config=$work/config
(enter '' && if [[ -e config || -L config ]]; then read_file config $((1 << 20)); fi) >"$config" ||
  fail import "$git_dir/config is not a readable regular file"
mapfile -d '' config_entries < <(lgit config --file "$config" --no-includes --null --list)
wait $! || fail import "cannot parse $git_dir/config"
config_values extensions.objectformat
format=${values[0]:-sha1}
config_values extensions.refstorage
if [[ ${format,,} != sha1 || ${values[0]:-files} != files ]]; then
  fail import "$repo uses another object or ref format, which repo-land cannot read"
fi
if (enter '' && [[ -e shallow || -L shallow ]]); then
  fail import "$repo is a shallow clone; fetch its full history first"
fi

# One URL fetches the base and takes the push, so what lands sits on what was checked.
url=''
config_values "remote.$remote.url"
urls=("${values[@]}")
if ((${#urls[@]})); then
  config_values "remote.$remote.pushurl"
  push_urls=("${values[@]}")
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
  normalized=$(normalize_url "$url")
  [[ -n $normalized ]] || fail preflight "cannot read $remote's URL"
  mapfile -d '' nix_entries < <(lgit config --file "$nix_repo/.git/config" --no-includes --null --get-regexp '^remote\..*\.(push)?url$')
  wait $! || fail preflight "cannot read the remotes of $nix_repo"
  for entry in "${nix_entries[@]}"; do
    [[ $entry == *$'\n'* ]] || continue
    if [[ $normalized == "$(normalize_url "${entry#*$'\n'}")" ]]; then
      fail preflight "$remote points at the nix repository ($url); it lands with nix-land"
    fi
  done
fi

landed_ref=refs/repo-land/landed
ref_value "refs/heads/$onto"
main_old=$ref_out
[[ -n $main_old ]] || fail preflight "no local $onto"

# Copies the repository's objects into the new directory $1 with plain file operations:
# directories and single-link regular files only, no alternates, within bounds. Every source is
# opened without following a symlink or blocking on a FIFO, and every file and directory is
# created new, so a swap in the repository during the copy can only fail the import and never
# writes outside $1. Git rehashes every object when the clone fetches them from there.
max_object_files=2000000 max_object_bytes=$((32 << 30))
copy_objects() (
  src=$git_dir/objects dst=$1
  shopt -s dotglob nullglob
  enter objects || exit 10
  for alternates in info/alternates info/http-alternates; do
    if [[ -e $alternates || -L $alternates ]]; then
      exit 11
    fi
  done
  totals=$(find . -type f -printf '%s\n' | awk '{ n++; s += $1 } END { print n + 0, s + 0 }') || exit 12
  read -r files bytes <<<"$totals"
  if ((files > max_object_files || bytes > max_object_bytes)); then
    printf '%s files, %s bytes\n' "$files" "$bytes"
    exit 14
  fi
  files=0 bytes=0 dirs=('')
  for ((i = 0; i < ${#dirs[@]}; i++)); do
    dir=${dirs[i]}
    cd -P -- "$src${dir:+/$dir}" 2>/dev/null || exit 15
    [[ $(pwd -P) == "$src${dir:+/$dir}" ]] || exit 15
    for name in *; do
      path=${dir:+$dir/}$name
      files=$((files + 1))
      if ((files > max_object_files)); then
        printf 'over %s files\n' "$max_object_files"
        exit 14
      fi
      if [[ -d $name && ! -L $name ]]; then
        mkdir -m 700 -- "$dst/$path" || exit 16
        dirs+=("$path")
        continue
      fi
      links=$(stat -c %h -- "$name") || links=''
      if [[ ! -f $name || -L $name || $links != 1 ]]; then
        printf '%s\n' "$path"
        exit 13
      fi
      dd if="$name" of="$dst/$path" iflag=nofollow,nonblock,noctty,count_bytes count=$((max_object_bytes - bytes + 1)) \
        oflag=nofollow conv=excl status=none 2>/dev/null || exit 16
      size=$(stat -c %s -- "$dst/$path") || exit 16
      bytes=$((bytes + size))
      if ((bytes > max_object_bytes)); then
        printf 'over %s bytes\n' "$max_object_bytes"
        exit 14
      fi
      links=$(stat -c %h -- "$name") || links=''
      if [[ ! -f $name || -L $name || $links != 1 ]]; then
        printf '%s\n' "$path"
        exit 13
      fi
    done
  done
)
imported=''
import_objects() {
  local out status=0
  [[ -z $imported ]] || return 0
  say "copying the objects of $repo"
  mkdir -m 700 -- "$work/objects" || fail import 'cannot create the staging directory'
  out=$(copy_objects "$work/objects" 2>>"$log") || status=$?
  case $status in
    0) ;;
    10) fail import "$git_dir/objects is not a plain directory" ;;
    11) fail import "$git_dir/objects borrows objects through alternates, which repo-land refuses" ;;
    13) fail import "$git_dir/objects holds a symlink, hard link or special file${out:+, such as $out}; git repack -a -d there replaces hard-linked objects" ;;
    14) fail import "$git_dir/objects is too large to copy ($out)" ;;
    15) fail import "a directory in $git_dir/objects moved or is a symlink" ;;
    16) fail import "a file in $git_dir/objects changed while it was copied; run repo-land again" ;;
    *) fail import "cannot copy $git_dir/objects; see the log" ;;
  esac
  if [[ -e $work/objects/info/alternates || -e $work/objects/info/http-alternates ]]; then
    fail import "$git_dir/objects borrows objects through alternates, which repo-land refuses"
  fi
  {
    lgit init --quiet --bare --template= "$stage" &&
      rm -rf -- "$stage/objects" &&
      mv -T -- "$work/objects" "$stage/objects"
  } >>"$log" 2>&1 || fail import 'cannot create the staging repository'
  imported=1
}

# The working clone: everything from here on happens in private repositories.
lgit init --quiet --template= "$wt" >>"$log" 2>&1 || fail preflight 'cannot create the clone'
cd "$wt" || fail preflight "cannot enter $wt"

remote_ref=''
if [[ -n $remote && $ref == "$remote/"* ]]; then
  remote_ref=${ref#"$remote/"}
  lgit check-ref-format "refs/heads/$remote_ref" || fail usage "$ref is not a branch of $remote"
fi
if [[ -n $remote ]]; then
  say "fetching $remote"
  refspecs=("+refs/heads/$onto:refs/land/base")
  [[ -z $remote_ref ]] || refspecs+=("+refs/heads/$remote_ref:refs/land/ref")
  ngit -C "$wt" fetch --quiet --no-tags -- "$url" "${refspecs[@]}" >>"$log" 2>&1 ||
    fail fetch "git fetch $remote failed, or it has no $onto${remote_ref:+ or $remote_ref}; see the log"
  base=$(lgit -C "$wt" rev-parse --verify --quiet 'refs/land/base^{commit}') || fail fetch "$remote has no $onto"
  # Local main may lag the remote, but commits nobody pushed would be published by the landing.
  if ! lgit -C "$wt" cat-file -e "$main_old^{commit}" 2>/dev/null ||
    ! lgit -C "$wt" merge-base --is-ancestor "$main_old" "$base"; then
    fail preflight "local $onto ($main_old) has commits that are not on $remote/$onto ($base); reconcile them first"
  fi
else
  import_objects
  # Landings stack on the last one until someone fast-forwards the local main.
  ref_value "$landed_ref"
  base=$main_old
  if [[ -n $ref_out ]] && lgit -C "$stage" merge-base --is-ancestor "$main_old" "$ref_out" 2>/dev/null; then
    base=$ref_out
  fi
  lgit -C "$stage" update-ref refs/land/base "$base" >>"$log" 2>&1 ||
    fail import "local $onto ($main_old) is not in the objects of $repo"
  lgit -C "$wt" fetch --quiet --no-tags -- "$stage" refs/land/base:refs/land/base >>"$log" 2>&1 ||
    fail import "cannot copy local $onto from $repo; see the log"
fi

if [[ -n $remote_ref ]]; then
  ref_sha=$(lgit -C "$wt" rev-parse --verify --quiet 'refs/land/ref^{commit}') || fail preflight "cannot resolve $ref to a commit"
else
  case $ref in
    refs/*) ref_value "$ref" ;;
    *) ref_value "refs/heads/$ref" ;;
  esac
  ref_sha=$ref_out
  if [[ -z $ref_sha && $ref =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
    ref_sha=$ref
  fi
  [[ -n $ref_sha ]] || fail preflight "cannot resolve $ref to a commit"
fi
if [[ $ref_sha == "$expected_sha" ]] && lgit -C "$wt" cat-file -e "$expected_sha^{commit}" 2>/dev/null; then
  lgit -C "$wt" update-ref refs/land/reviewed "$expected_sha"
else
  import_objects
  commit=$(lgit -C "$stage" rev-parse --verify --quiet "$ref_sha^{commit}") ||
    fail import "$ref ($ref_sha) is not a commit in the objects of $repo"
  [[ $commit == "$expected_sha" ]] || fail preflight "expected reviewed commit $expected_sha, found $commit at $ref"
  lgit -C "$stage" update-ref refs/land/reviewed "$expected_sha" >>"$log" 2>&1 ||
    fail import "cannot record $expected_sha in the staging repository"
  lgit -C "$wt" fetch --quiet --no-tags -- "$stage" refs/land/reviewed:refs/land/reviewed >>"$log" 2>&1 ||
    fail import "the objects of $repo do not hold $expected_sha and its history, or are corrupt; see the log"
fi
[[ $(lgit -C "$wt" rev-parse 'refs/land/reviewed^{commit}') == "$expected_sha" ]] ||
  fail preflight 'the clone does not hold the reviewed commit'

# A second clone of the nix repository, under any path or URL, still shares its history.
if [[ -d $nix_repo/.git ]]; then
  guard_out=$(git-repo-guard "$nix_repo" 2>&1) || fail preflight "cannot check against $nix_repo: ${guard_out//$'\n'/; }"
  nix_roots=$(lgit --git-dir="$nix_repo/.git" -c safe.directory="$nix_repo" rev-list --max-parents=0 refs/heads/main 2>>"$log") ||
    fail preflight "cannot read the root commits of $nix_repo"
  roots=$(lgit -C "$wt" rev-list --max-parents=0 refs/land/base refs/land/reviewed)
  if [[ -n $nix_roots ]] && grep -qxFf <(printf '%s\n' "$nix_roots") <<<"$roots"; then
    fail preflight "$repo shares history with the nix repository; it lands with nix-land"
  fi
fi

# The landing reaches the repository only as new files: a pack with the objects it lacks, then
# refs/repo-land/landed by compare-and-swap under git's lock file. No branch moves, so no work
# tree changes under anyone; whoever owns the checkout fast-forwards it.
new_file() {
  dd of="$1" oflag=nofollow conv=excl status=none 2>/dev/null
}
install_pack() (
  enter objects/pack || exit 1
  for ext in pack idx; do
    name=pack-$1.$ext
    if [[ -e $name || -L $name ]]; then
      continue
    fi
    part=.tmp-repo-land-$$-$RANDOM.$ext
    new_file "$part" <"$work/pack/pack-$1.$ext" || exit 1
    mv -T -- "$part" "$name" || exit 1
  done
)
move_landed() (
  enter refs || exit 1
  if [[ ! -e repo-land && ! -L repo-land ]]; then
    mkdir -- repo-land 2>/dev/null || true
  fi
  enter refs/repo-land || exit 1
  printf '%s\n' "$2" | new_file landed.lock || exit 2
  status=0
  current=$(read_ref "$landed_ref") || status=$?
  if ((status > 1)) || [[ $current != "$1" ]]; then
    rm -f -- landed.lock
    exit 3
  fi
  if ! mv -T -- landed.lock landed; then
    rm -f -- landed.lock
    exit 1
  fi
)
# Sets unpublished to why $1, from objects in clone $2, did not reach the repository.
unpublished=''
publish() {
  local target=$1 clone=$2 pack old status=0
  unpublished=''
  mkdir -p -- "$work/pack"
  if ! pack=$(printf '%s\n^%s\n' "$target" "$main_old" | lgit -C "$clone" pack-objects --revs --quiet "$work/pack/pack" 2>>"$log"); then
    unpublished="cannot pack $target; see the log"
    return 0
  fi
  if ! install_pack "$pack"; then
    unpublished="cannot write its objects into $git_dir/objects/pack"
    return 0
  fi
  old=$(read_ref "$landed_ref") || status=$?
  if ((status > 1)); then
    unpublished="$landed_ref in $repo is a symlink or unreadable"
    return 0
  fi
  if [[ -n $old ]] && lgit -C "$clone" merge-base --is-ancestor "$target" "$old" 2>/dev/null; then
    return 0
  fi
  status=0
  move_landed "$old" "$target" || status=$?
  case $status in
    0) ;;
    2) unpublished="$landed_ref is locked in $repo" ;;
    3) unpublished="$landed_ref moved in $repo during the landing" ;;
    *) unpublished="cannot write $landed_ref in $repo" ;;
  esac
}
finish() {
  publish "$1" "$2"
  if [[ -n $unpublished ]]; then
    [[ -n $remote ]] || fail push "$1 cannot reach $repo: $unpublished"
    say "landed on $remote/$onto, but $unpublished; git fetch $remote brings it"
  else
    say "landed as $1, in $landed_ref of $repo"
  fi
  if lgit -C "$2" merge-base --is-ancestor "$main_old" "$1" 2>/dev/null; then
    say "to bring the local $onto up to date, run git merge --ff-only $1 with $onto checked out"
  else
    say "the local $onto ($main_old) is not an ancestor of $1; reconcile it with $1"
  fi
  echo "LANDED $1"
  exit 0
}

# A landing already on the remote main, from an earlier run or from no rebase at all: only
# the local main is left to move.
record_scope=$(printf '%s\n%s\n' "${url:-local}" "$onto" | sha256sum | cut -c1-16)
record=$log_dir/landed/$record_scope/$expected_sha
landed_before=''
if [[ -f $record ]]; then
  landed_before=$(head -c 200 -- "$record") || landed_before=''
  if ! [[ $landed_before =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] ||
    ! lgit -C "$wt" merge-base --is-ancestor "$landed_before" "$base" 2>/dev/null; then
    landed_before=''
  fi
fi
if [[ -z $landed_before ]] && lgit -C "$wt" merge-base --is-ancestor "$expected_sha" "$base"; then
  landed_before=$expected_sha
fi
if [[ -n $landed_before ]]; then
  if lgit -C "$wt" merge-base --is-ancestor "$landed_before" "$main_old"; then
    say "$ref already landed as $landed_before"
    echo "LANDED $landed_before"
    exit 0
  fi
  if [[ -n $dry_run ]]; then
    say "dry run: $ref already landed on $remote/$onto as $landed_before; local $onto is behind"
    echo "CHECKED $landed_before"
    exit 0
  fi
  say "$ref already landed on $remote/$onto as $landed_before"
  finish "$landed_before" "$wt"
fi

fork=$(lgit -C "$wt" merge-base refs/land/base refs/land/reviewed) || fail rebase "$ref shares no history with $onto"
# Rebase and range-diff both skip merges, so content that lives only in a merge would vanish.
merges=$(lgit -C "$wt" rev-list --merges "$fork..$expected_sha")
if [[ -n $merges ]]; then
  first=${merges%%$'\n'*}
  fail rebase "the reviewed range holds $(wc -l <<<"$merges") merge commit(s), such as ${first:0:12} ($(lgit -C "$wt" log -1 --format=%s "$first")); make $ref linear on $onto and review it again"
fi
reviewed_count=$(lgit -C "$wt" rev-list --count "$fork..$expected_sha")
behind=$(lgit -C "$wt" rev-list --count "$fork..$base")
say "$ref at ${expected_sha:0:12}: $reviewed_count reviewed commit(s), $behind commit(s) behind $onto at ${base:0:12}"

lgit -C "$wt" switch --quiet -c land "$expected_sha" >>"$log" 2>&1 || fail rebase 'cannot check out the reviewed commit'
if ! lgit -C "$wt" -c rebase.autoSquash=false -c rebase.updateRefs=false rebase --onto "$base" "$fork" land >>"$log" 2>&1; then
  stopped=$(lgit -C "$wt" rev-parse --verify --quiet REBASE_HEAD) || stopped=''
  conflicts=$(lgit -C "$wt" diff --name-only --diff-filter=U | head -n 10 | paste -sd, -) || conflicts=''
  lgit -C "$wt" rebase --abort >/dev/null 2>&1 || true
  if [[ -n $stopped ]]; then
    fail rebase "reviewed commit ${stopped:0:12} ($(lgit -C "$wt" log -1 --format=%s "$stopped")) conflicts with $onto${conflicts:+ in: $conflicts}; rebase $ref on $onto and review it again"
  fi
  fail rebase 'git rebase failed; see the log'
fi
landed=$(lgit -C "$wt" rev-parse HEAD)

# Every reviewed patch must come through the rebase identical: same message, author and
# diff, context lines included, in the same order.
range_diff=$(lgit -C "$wt" range-diff --no-color --no-dual-color -s "$fork..$expected_sha" "$base..$landed" 2>>"$log") ||
  fail range-diff 'git range-diff failed; see the log'
lgit -C "$wt" range-diff --no-color --no-dual-color "$fork..$expected_sha" "$base..$landed" >>"$log" 2>&1 || true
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
  head_now=$(lgit -C "$wt" rev-parse --verify --quiet HEAD) || head_now=''
  [[ $head_now == "$landed" ]] || fail test 'the test moved the clone off the landing'
  replaced=$(lgit -C "$wt" for-each-ref refs/replace)
  [[ -z $replaced && ! -e $wt/.git/info/grafts && ! -e $wt/.git/shallow ]] ||
    fail test 'the test added replace refs, grafts or a shallow file to the clone'
fi
{
  lgit init --quiet --template= "$pc" &&
    lgit -C "$pc" fetch --quiet --no-tags -- "$wt" "$base:refs/land/base" "$main_old:refs/land/local" "$landed:refs/land/landed" &&
    [[ $(lgit -C "$pc" rev-parse refs/land/base) == "$base" && $(lgit -C "$pc" rev-parse refs/land/local) == "$main_old" &&
    $(lgit -C "$pc" rev-parse refs/land/landed) == "$landed" ]] &&
    lgit -C "$pc" checkout --quiet --detach "$landed"
} >>"$log" 2>&1 || fail push "cannot copy $landed into a fresh clone; see the log"
cd "$pc" || fail push "cannot enter $pc"

if [[ -z $remote ]]; then
  finish "$landed" "$pc"
fi

if ! ngit -C "$pc" config --get hook.betterleaks-push-gate.event >/dev/null ||
  ! ngit -C "$pc" config --get hook.betterleaks-push-gate.command >/dev/null; then
  fail push 'the Betterleaks push gate is not configured for this git'
fi
say "pushing $landed to $remote/$onto"
# Not forced: a remote main that moved since the fetch refuses the push.
if ! ngit -C "$pc" push -- "$url" "$landed:refs/heads/$onto" >>"$log" 2>&1; then
  now=$(ngit -C "$pc" ls-remote -- "$url" "refs/heads/$onto" 2>>"$log" | cut -f1) || now=''
  if [[ -n $now && $now != "$base" ]]; then
    fail push "$remote/$onto moved to $now since the fetch; run repo-land again"
  fi
  fail push "git push was refused (Betterleaks or the remote); see the log"
fi
if ! (umask 077 && mkdir -p -- "${record%/*}" && printf '%s\n' "$landed" >"$record"); then
  say "pushed, but could not record the landing in $record"
fi
finish "$landed" "$pc"
