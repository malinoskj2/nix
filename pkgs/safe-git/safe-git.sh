# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: safe-git [--main <checkout>] [--bare] -C <directory> [--] <git arguments>...
       safe-git [--main <checkout>] --main-of <directory>
       safe-git [--main <checkout>] --get-config <key> -C <directory>

Run git in a checkout a sandbox can write, without letting the checkout choose
any program git runs. <checkout> is a main checkout, whose .git is a plain
directory, or a linked worktree, whose .git is a regular file naming
<main>/.git/worktrees/<name> with no symlink on the way. With --main, that
main checkout must be <checkout>. <directory> is the checkout or a directory
inside it, where git runs. --main-of prints the main checkout's path.
--bare runs git without the work tree or index, for commands that only read
objects and refs. --get-config prints the values of one key from the
repository's own config file, parsed without includes and never evaluated.

Git never reads the repository's config, config.worktree, hooks, info/attributes
or modules: it runs against a private common directory whose config this tool
writes, which links back only to the repository's objects, refs, logs,
worktrees, shallow file and info/exclude. System config is off, global config
is an empty private file, every GIT_* variable is cleared, replace refs and
grafts are ignored, no protocol is allowed, and fsmonitor, hooks, the pager,
the untracked cache and submodule recursion are off. A checkout whose index
records a submodule is refused, since git would run inside it with its own
config. Exits 128 when the checkout is refused.
USAGE
}

fail() {
  echo "safe-git: $*" >&2
  exit 128
}

main_arg='' checkout='' main_of='' bare='' get_config=''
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
    --bare)
      bare=1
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
[[ -n $main_of$get_config || $# -gt 0 ]] || {
  usage >&2
  exit 2
}

real_git=${SAFE_GIT_REAL:-@git@}

# The checkout itself may sit below a symlink the caller trusts; nothing the checkout
# chooses may.
start=$(realpath -e -- "$checkout" 2>/dev/null) && [[ -d $start ]] || fail "$checkout is not a directory"
top=$start
until [[ -e $top/.git || -L $top/.git ]]; do
  [[ $top != / ]] || fail "$checkout is not in a Git checkout"
  top=$(dirname -- "$top")
done
dot=$top/.git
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
  mapfile -t lines <"$dot" || fail "cannot read $dot"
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
else
  fail "$top is not a Git checkout"
fi
for f in HEAD index; do
  [[ -L $gitdir/$f ]] && fail "$gitdir/$f is a symlink"
done
[[ -f $gitdir/HEAD ]] || fail "$gitdir has no HEAD"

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

# The repository config is only parsed, from a fixed directory, for the two extensions that
# change how its files are read.
clean_git() {
  (cd / && env -i PATH="$PATH" HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_PAGER=cat \
    "$real_git" --no-pager "$@")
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
for name in objects refs packed-refs logs worktrees shallow reftable; do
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

work_tree=(GIT_WORK_TREE="$top")
[[ -z $bare ]] || work_tree=()
run() {
  env -i "${keep[@]}" GIT_DIR="$gitdir" GIT_COMMON_DIR="$shadow" "${work_tree[@]}" \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$shadow/global" GIT_ATTR_NOSYSTEM=1 \
    GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= GIT_OPTIONAL_LOCKS=0 \
    GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat PAGER=cat GIT_EDITOR=: GIT_SEQUENCE_EDITOR=: \
    "$real_git" --no-pager "${overrides[@]}" "$@"
}

# A submodule's own git directory and config would decide what runs inside it.
cd -- "$start" || fail "cannot enter $start"
if [[ -z $bare ]]; then
  index=$(run ls-files --stage -z :/ | tr '\0' '\n') || fail "cannot read the index of $top"
  [[ $'\n'$index != *$'\n'160000\ * ]] || fail "$top records submodules"
fi

run "$@"
