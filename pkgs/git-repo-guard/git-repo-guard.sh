# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: git-repo-guard <repository>

Exit 0 when the repository's own Git state runs nothing: <repository>/.git is
a directory without a commondir redirect, its config sets only allowlisted
keys (no include, extension, hook, filter, helper, program or command), its
remotes and submodules use https, ssh or scp-style URLs, submodules set only
url and a boolean active, and its hooks directory holds only
the *.sample files git init writes. The same holds for every directory under
.git/modules, and for the git directory of every submodule the index records:
those may also set core.worktree, inside the repository. A submodule's .git
file must point into .git/modules, no symlink may lead to a submodule, and
nothing under .git/modules is a symlink. Otherwise print each problem and
exit 1. Exit 2 on usage errors. The config is parsed, never evaluated.
USAGE
}

case ${1:-} in
  -h | --help)
    usage
    exit 0
    ;;
  '' | -*)
    usage >&2
    exit 2
    ;;
esac
[[ $# == 1 ]] || {
  usage >&2
  exit 2
}

problems=()
problem() { problems+=("$*"); }
# A traversal that fails must never read as an empty, safe directory.
cannot_scan() {
  echo "git-repo-guard: cannot scan $1" >&2
  exit 1
}

root=$(realpath -e -- "$1") || cannot_scan "$1"
git_dir=$root/.git
if [[ -L $git_dir || ! -d $git_dir ]]; then
  echo "git-repo-guard: $1/.git is not a plain directory" >&2
  exit 1
fi
[[ -e $git_dir/commondir || -L $git_dir/commondir ]] && problem "$git_dir/commondir redirects the repository"

allowed='^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)'
allowed+='|remote\.[^.]+\.(url|pushurl|fetch|tagopt|prune)'
allowed+='|branch\..+\.(remote|merge|base|rebase)'
# What git submodule add and init write; update and the rest can name a command.
allowed+='|submodule\..+\.(url|active)'
allowed+='|push\.(autosetupremote|default)|user\.(name|email))$'
# A submodule's git directory also records where its working tree is.
module_allowed='^core\.worktree$'
host='[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?'
user='[A-Za-z0-9._][A-Za-z0-9._-]*'
url_re="^(https://([^/@[:space:]]+@)?$host(:[0-9]+)?/|ssh://($user@)?$host(:[0-9]+)?/|$user@$host:)[^[:space:]]+$"

# Inside the repository's working tree, outside .git, and reached without a symlink.
inside_worktree() {
  local lexical real
  lexical=$(realpath -m -s -- "$1") && real=$(realpath -m -- "$1") || return 1
  [[ $lexical == "$real" && ($lexical == "$root" || $lexical == "$root"/*) ]] &&
    [[ $lexical != "$root/.git" && $lexical != "$root/.git/"* ]]
}

check_config() {
  local config=$1 extra=${2:-} entries entry key value
  if [[ -L $config || (-e $config && ! -f $config) ]]; then
    problem "$config is not a regular file"
    return 0
  fi
  [[ -f $config ]] || return 0
  if ! entries=$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git config --file "$config" --no-includes --list -z 2>&1 | tr '\0' '\036'); then
    problem "$config does not parse: ${entries//$'\036'/ }"
    return 0
  fi
  while IFS= read -r -d $'\036' entry; do
    key=${entry%%$'\n'*}
    value=${entry#*$'\n'}
    [[ $entry == *$'\n'* ]] || value=
    if [[ ! $key =~ $allowed && ! (-n $extra && $key =~ $extra) ]]; then
      problem "$config sets $key"
    elif [[ $key =~ ^(remote\..+\.(push)?url|submodule\..+\.url)$ && ! $value =~ $url_re ]]; then
      problem "$config sets $key to an unexpected kind of URL"
    elif [[ $key =~ ^submodule\..+\.active$ && ! ${value,,} =~ ^(|true|false|yes|no|on|off|1|0)$ ]]; then
      problem "$config sets $key to something other than a boolean"
    elif [[ $key == core.worktree ]]; then
      [[ $value == /* ]] || value=$(dirname -- "$config")/$value
      inside_worktree "$value" || problem "$config sets core.worktree outside $root"
    fi
  done <<<"$entries"
}

# Git runs a hook by its path, so a hooks directory it cannot list must not pass as empty.
check_hooks() {
  local hooks=$1 out
  if [[ -L $hooks || (-e $hooks && ! -d $hooks) ]]; then
    problem "$hooks is not a plain directory"
  elif [[ -d $hooks ]]; then
    out=$(find "$hooks" -mindepth 1 -maxdepth 1 ! \( -type f -name '*.sample' \) -print) || cannot_scan "$hooks"
    while IFS= read -r hook; do
      [[ -z $hook ]] || problem "$hook is a hook"
    done <<<"$out"
  fi
}

check_git_dir() {
  local dir=$1
  [[ -e $dir/commondir || -L $dir/commondir ]] && problem "$dir/commondir redirects the git directory"
  check_config "$dir/config" "$module_allowed"
  check_hooks "$dir/hooks"
}

# Submodule names choose any directory below .git/modules as a git directory, so every one
# is checked as if it were.
check_git_dir_tree() {
  local top=$1 entries entry
  mapfile -d '' entries < <(find "$top" \( -type l -printf 'l%p\0' \) -o \( -type d -printf 'd%p\0' \))
  wait $! || cannot_scan "$top"
  for entry in "${entries[@]}"; do
    case $entry in
      l*) problem "${entry#l} is a symlink" ;;
      d*) check_git_dir "${entry#d}" ;;
    esac
  done
}

check_config "$git_dir/config"
check_hooks "$git_dir/hooks"

modules=$git_dir/modules
if [[ -L $modules || (-e $modules && ! -d $modules) ]]; then
  problem "$modules is not a plain directory"
elif [[ -d $modules ]]; then
  check_git_dir_tree "$modules"
fi

# Git status and diff run Git inside every submodule the index records, with that
# submodule's own config. The index is only read once the config is known to be safe.
if ! ((${#problems[@]})); then
  mapfile -d '' gitlinks < <(
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git --git-dir="$git_dir" --work-tree="$root" \
      -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false \
      ls-files --stage -z
  )
  wait $! || cannot_scan "the index of $git_dir"
  for gitlink in "${gitlinks[@]}"; do
    [[ $gitlink == 160000\ * ]] || continue
    path=${gitlink#*$'\t'}
    inside_worktree "$root/$path" || {
      problem "submodule $path is reached through a symlink"
      continue
    }
    dot_git=$root/$path/.git
    if [[ -L $dot_git ]]; then
      problem "$dot_git is a symlink"
    elif [[ -f $dot_git ]]; then
      line=''
      [[ -r $dot_git ]] || cannot_scan "$dot_git"
      IFS= read -r line <"$dot_git" || [[ -n $line ]] || cannot_scan "$dot_git"
      target=${line#gitdir: }
      [[ $target == /* ]] || target=$root/$path/$target
      lexical=$(realpath -m -s -- "$target") || cannot_scan "$dot_git"
      real=$(realpath -m -- "$target") || cannot_scan "$dot_git"
      if [[ $lexical != "$real" || $lexical != "$root/.git/modules/"* ]]; then
        problem "$dot_git points outside $root/.git/modules"
      fi
    elif [[ -d $dot_git ]]; then
      check_git_dir_tree "$dot_git"
    elif [[ -e $dot_git ]]; then
      problem "$dot_git is not a file or directory"
    fi
  done
fi

if ((${#problems[@]})); then
  printf 'git-repo-guard: %s\n' "${problems[@]}" >&2
  exit 1
fi
