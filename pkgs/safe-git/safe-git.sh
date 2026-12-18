# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: safe-git [--main <checkout>] [--bare] [--respect-filemode] [--timeout <seconds>] -C <directory> [--] <git arguments>...
       safe-git [--main <checkout>] --main-of <directory>
       safe-git --top-of <directory>
       safe-git [--main <checkout>] --get-config <key> -C <directory>

Run git in a checkout a sandbox can write, without letting the checkout choose
any program git runs. <checkout> is a main checkout, whose .git is a plain
directory, or a linked worktree, whose .git is a regular file naming
<main>/.git/worktrees/<name> with no symlink on the way. With --main, that
main checkout must be <checkout>. <directory> is the checkout or a directory
inside it, where git runs. --main-of prints the main checkout's path, as the
checkout's own .git pointer names it: a sandbox that writes both checkouts can
make one name the other, so name a main checkout from records the host keeps.
--top-of prints the top of the checkout holding <directory>, found by looking
for .git without reading anything.
--bare runs git without the work tree or index, for commands that only read
objects and refs. --get-config prints the values of one key from the
repository's own config file, parsed without includes and never evaluated.
--respect-filemode honors the repository's core.filemode boolean. By default
executable-bit changes stay visible even if the checkout asks to hide them.

Git never reads the repository's config, config.worktree, hooks, info/attributes
or modules: it runs against a private common directory whose config this tool
writes, which links back only to the repository's objects, refs, logs,
worktrees, shallow file and info/exclude. System config is off, global config
is an empty private file, every GIT_* variable is cleared, replace refs and
grafts are ignored, no protocol is allowed, and fsmonitor, hooks, the pager,
the untracked cache and submodule recursion are off. A checkout whose index
records a submodule is refused, since git would run inside it with its own
config, and so is worktree remove without --force. Git reads a private copy of
the index, so changes a command makes to the index are discarded.

A FIFO or device where git expects a file would block git forever: the files
this tool and git read first must be regular, and git is stopped after
--timeout seconds (300 by default) for whatever else it opens. Exits 128 when
the checkout is refused or git times out. When it runs on a terminal, git stays
in the terminal's foreground, so Ctrl-C stops it.
USAGE
}

fail() {
  echo "safe-git: $*" >&2
  exit 128
}

main_arg='' checkout='' main_of='' top_of='' bare='' get_config='' respect_filemode='' git_timeout=300
while (($#)); do
  case $1 in
    --main)
      (($# >= 2)) || fail '--main needs a path'
      main_arg=$2
      shift 2
      ;;
    -C)
      (($# >= 2)) || fail '-C needs a path'
      checkout=$2
      shift 2
      ;;
    --main-of)
      (($# >= 2)) || fail '--main-of needs a path'
      checkout=$2 main_of=1
      shift 2
      ;;
    --top-of)
      (($# >= 2)) || fail '--top-of needs a path'
      checkout=$2 top_of=1
      shift 2
      ;;
    --timeout)
      (($# >= 2)) && [[ $2 =~ ^[1-9][0-9]{0,5}$ ]] || fail '--timeout needs a number of seconds'
      git_timeout=$2
      shift 2
      ;;
    --bare)
      bare=1
      shift
      ;;
    --respect-filemode)
      respect_filemode=1
      shift
      ;;
    --get-config)
      (($# >= 2)) || fail '--get-config needs a key'
      get_config=$2
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    *) break ;;
  esac
done
[[ -n $checkout ]] || {
  usage >&2
  exit 2
}
[[ -n $main_of$top_of$get_config || $# -gt 0 ]] || {
  usage >&2
  exit 2
}

real_git=${SAFE_GIT_REAL:-@git@}

# Without --foreground, timeout moves the command out of the terminal's process group, and
# Ctrl-C would leave it running.
bounded() {
  if [[ -t 0 || -t 1 || -t 2 ]]; then
    timeout --foreground "$@"
  else
    timeout "$@"
  fi
}

# The checkout itself may sit below a symlink the caller trusts; nothing the checkout
# chooses may.
start=$(realpath -e -- "$checkout" 2>/dev/null) && [[ -d $start ]] || fail "$checkout is not a directory"
top=$start
until [[ -e $top/.git || -L $top/.git ]]; do
  [[ $top != / ]] || fail "$checkout is not in a Git checkout"
  top=$(dirname -- "$top")
done
dot=$top/.git
if [[ -n $top_of ]]; then
  printf '%s\n' "$top"
  exit 0
fi
# A sandbox can put a FIFO where a file is expected, or swap one in after a check; opening it
# would block, so every read is bounded.
read_small() {
  [[ -f $1 && ! -L $1 ]] || return 1
  bounded --kill-after=1 10 head -c 65536 -- "$1"
}
no_symlinks() {
  local lexical real
  lexical=$(realpath -m -s -- "$1") && real=$(realpath -m -- "$1") && [[ $lexical == "$real" ]]
}

if [[ -L $dot ]]; then
  fail "$dot is a symlink"
elif [[ -d $dot ]]; then
  main=$top common=$dot gitdir=$dot
  [[ -e $common/commondir || -L $common/commondir ]] && fail "$common/commondir redirects the repository"
elif [[ -f $dot ]]; then
  text=$(read_small "$dot") || fail "cannot read $dot"
  mapfile -t lines <<<"$text"
  ((${#lines[@]} == 1)) || fail "$dot holds more than a gitdir line"
  pointer=${lines[0]}
  [[ $pointer == 'gitdir: '?* ]] || fail "$dot is not a gitdir pointer"
  target=${pointer#gitdir: }
  [[ $target == /* ]] || target=$top/$target
  no_symlinks "$target" || fail "$dot points through a symlink"
  gitdir=$(realpath -m -s -- "$target")
  [[ $gitdir =~ ^(/.+)/\.git/worktrees/([^/]+)$ ]] || fail "$dot does not point into a .git/worktrees directory"
  main=${BASH_REMATCH[1]}
  common=$main/.git
  [[ -d $gitdir && ! -L $gitdir ]] || fail "$gitdir is not a directory"
  [[ -d $common && ! -L $common ]] || fail "$common is not a plain directory"
  [[ $main != "$top" ]] || fail "$top points at its own worktrees"
  [[ -f $gitdir/gitdir && ! -L $gitdir/gitdir ]] || fail "$gitdir has no gitdir file"
  text=$(read_small "$gitdir/gitdir") || fail "cannot read $gitdir/gitdir"
  mapfile -t back <<<"$text"
  [[ ${#back[@]} == 1 && ${back[0]} == "$top/.git" ]] || fail "$gitdir belongs to another checkout than $top"
else
  fail "$top is not a Git checkout"
fi
for f in HEAD index; do
  [[ -L $gitdir/$f ]] && fail "$gitdir/$f is a symlink"
done
[[ -f $gitdir/HEAD ]] || fail "$gitdir has no HEAD"
for f in "$gitdir/index" "$common/packed-refs" "$common/shallow" "$common/info/exclude" "$common/config"; do
  [[ ! -e $f || -f $f ]] || fail "$f is not a regular file"
done
linked=(objects refs packed-refs logs worktrees shallow reftable info info/exclude)
for name in "${linked[@]}"; do
  [[ -L $common/$name ]] && fail "$common/$name is a symlink"
done
[[ -e $common/objects/info/alternates || -L $common/objects/info/alternates ]] &&
  fail "$common borrows objects from elsewhere"

if [[ -n $main_arg ]]; then
  want=$(realpath -e -- "$main_arg" 2>/dev/null) || fail "$main_arg does not exist"
  [[ $main == "$want" ]] || fail "$top belongs to $main, not $want"
fi

if [[ -n $main_of ]]; then
  printf '%s\n' "$main"
  exit 0
fi

shadow=$(mktemp -d "${TMPDIR:-/tmp}/safe-git.XXXXXX") || fail 'cannot create a private directory'
trap 'rm -rf -- "$shadow"' EXIT

# Parse individual settings from a fixed directory, without following includes.
clean_git() {
  (cd / && bounded --kill-after=1 10 env -i PATH="$PATH" HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 \
    GIT_CONFIG_GLOBAL=/dev/null GIT_PAGER=cat "$real_git" --no-pager "$@")
}
if [[ -n $get_config ]]; then
  [[ -f $common/config && ! -L $common/config ]] || exit 1
  [[ $get_config =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || fail "bad config key $get_config"
  clean_git config --file "$common/config" --no-includes --get-all "$get_config"
  exit
fi
extension() {
  [[ -f $common/config && ! -L $common/config ]] || return 0
  clean_git config --file "$common/config" --no-includes --get "extensions.$1" 2>/dev/null || true
}
format=$(extension objectformat)
refs=$(extension refstorage)
[[ -z $format || $format == sha1 || $format == sha256 ]] || fail "unknown object format $format"
[[ -z $refs || $refs == files || $refs == reftable ]] || fail "unknown ref storage $refs"
{
  clean_git config --file "$shadow/config" core.bare "${bare:-false}"
  if [[ -n $format$refs ]]; then
    clean_git config --file "$shadow/config" core.repositoryformatversion 1
    [[ -z $format ]] || clean_git config --file "$shadow/config" extensions.objectformat "$format"
    [[ -z $refs ]] || clean_git config --file "$shadow/config" extensions.refstorage "$refs"
  else
    clean_git config --file "$shadow/config" core.repositoryformatversion 0
  fi
} || fail 'cannot write the private config'
: >"$shadow/global"
for name in "${linked[@]:0:7}"; do
  ln -s -- "$common/$name" "$shadow/$name"
done
mkdir "$shadow/info"
ln -s -- "$common/info/exclude" "$shadow/info/exclude"

keep=()
for name in PATH HOME USER LOGNAME LANG LANGUAGE TZ TERM TMPDIR XDG_CONFIG_HOME "${!LC_@}"; do
  [[ -v $name ]] && keep+=("$name=${!name}")
done

overrides=(
  -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false
  -c core.pager=cat -c core.askPass= -c core.sshCommand=false -c core.sparseCheckout=false
  -c core.splitIndex=false -c credential.helper= -c protocol.allow=never
  -c diff.ignoreSubmodules=all -c submodule.recurse=false
  -c status.submoduleSummary=false -c fetch.recurseSubmodules=false
  -c gc.auto=0 -c maintenance.auto=false -c log.showSignature=false
)

# Only a successful boolean parse can suppress mode changes. Never forward raw config.
if [[ -n $respect_filemode && -f $common/config && ! -L $common/config ]] &&
  filemode=$(clean_git config --file "$common/config" --no-includes --type=bool --get core.filemode 2>/dev/null) &&
  [[ $filemode == false ]]; then
  overrides+=(-c core.filemode=false)
fi

work_tree=(GIT_WORK_TREE="$top")
[[ -z $bare ]] || work_tree=()
run() {
  bounded --kill-after=5 "$git_timeout" env -i "${keep[@]}" GIT_DIR="$gitdir" GIT_COMMON_DIR="$shadow" "${work_tree[@]}" \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$shadow/global" GIT_ATTR_NOSYSTEM=1 \
    GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= GIT_OPTIONAL_LOCKS=0 \
    GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat PAGER=cat GIT_EDITOR=: GIT_SEQUENCE_EDITOR=: \
    "$real_git" --no-pager "${overrides[@]}" "$@"
}

# A submodule's own git directory and config would decide what runs inside it.
# A sandbox can rewrite the index at any time, so git reads a private copy, the same one
# checked here; changes git makes to it are discarded.
cd -- "$start" || fail "cannot enter $start"
if [[ -z $bare ]]; then
  if [[ -e $gitdir/index || -L $gitdir/index ]]; then
    [[ -f $gitdir/index ]] && bounded --kill-after=1 60 cp -P -- "$gitdir/index" "$shadow/index" &&
      [[ -f $shadow/index && ! -L $shadow/index ]] ||
      fail "cannot copy the index of $top"
  fi
  work_tree+=(GIT_INDEX_FILE="$shadow/index")
  # A split index reads its shared part from the repository again; fold it into the copy once.
  [[ ! -e $shadow/index ]] || run update-index --no-split-index ||
    fail "cannot read the index of $top"
  index=$(run ls-files --stage -z :/ | tr '\0' '\n') || fail "cannot read the index of $top"
  [[ $'\n'$index != *$'\n'160000\ * ]] || fail "$top records submodules"
fi

# Without --force, worktree remove runs status inside the worktree it removes, which
# follows a gitlink into a submodule with its own config.
args=("$@")
for ((i = 0; i + 1 < ${#args[@]}; i++)); do
  [[ ${args[i]} == worktree && ${args[i + 1]} == remove ]] || continue
  force=''
  for arg in "${args[@]:i+2}"; do
    [[ $arg != -- ]] || break
    case $arg in
      --force | -f) force=1 ;;
      --no-force) force='' ;;
    esac
  done
  [[ -n $force ]] || fail 'worktree remove needs --force'
done

status=0
run "$@" || status=$?
((status != 124)) || fail "git $1 timed out after ${git_timeout}s"
# 137 is timeout's status after git ignored the first signal, and also a git killed otherwise.
((status != 137)) || fail "git $1 timed out or was killed"
exit "$status"
