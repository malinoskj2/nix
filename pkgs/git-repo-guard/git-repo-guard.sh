# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: git-repo-guard <repository>

Exit 0 when the repository's own Git state runs nothing: <repository>/.git is
a directory without a commondir redirect, its config sets only allowlisted
keys (no include, extension, hook, filter, helper, program or command), its
remotes use https, ssh or scp-style URLs, and its hooks directory holds only
the *.sample files git init writes. The same holds for every submodule's git
directory under .git/modules, which may also set core.worktree, and nothing
there is a symlink. Otherwise print each problem and exit 1.
Exit 2 on usage errors. The config is parsed, never evaluated.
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

git_dir=$1/.git
problems=()
problem() { problems+=("$*"); }

if [[ -L $git_dir || ! -d $git_dir ]]; then
  echo "git-repo-guard: $git_dir is not a plain directory" >&2
  exit 1
fi
[[ -e $git_dir/commondir || -L $git_dir/commondir ]] && problem "$git_dir/commondir redirects the repository"

allowed='^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)'
allowed+='|remote\.[^.]+\.(url|pushurl|fetch|tagopt|prune)'
allowed+='|branch\..+\.(remote|merge|base|rebase)'
allowed+='|push\.(autosetupremote|default)|user\.(name|email))$'
# A submodule's git directory also records where its working tree is.
module_allowed='^core\.worktree$'

check_config() {
  local config=$1 extra=${2:-} entries entry key value
  [[ -L $config ]] && problem "$config is a symlink"
  [[ -f $config && ! -L $config ]] || return 0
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
    elif [[ $key =~ ^remote\..+\.(push)?url$ && ! $value =~ ^(https://|ssh://|[A-Za-z0-9._][A-Za-z0-9._-]*@[A-Za-z0-9.-]+:)[^[:space:]]+$ ]]; then
      problem "$config sets $key to an unexpected kind of URL"
    fi
  done <<<"$entries"
}

check_hooks() {
  local hooks=$1 hook
  if [[ -L $hooks ]]; then
    problem "$hooks is a symlink"
  elif [[ -d $hooks ]]; then
    for hook in "$hooks"/* "$hooks"/.[!.]*; do
      [[ -e $hook || -L $hook ]] || continue
      if [[ $hook != *.sample || -L $hook || ! -f $hook ]]; then
        problem "$hook is a hook"
      fi
    done
  fi
}

check_config "$git_dir/config"
check_hooks "$git_dir/hooks"

# Git with submodule.recurse runs the submodules' own config and hooks too.
modules=$git_dir/modules
if [[ -L $modules ]]; then
  problem "$modules is a symlink"
elif [[ -d $modules ]]; then
  # A traversal that fails must never read as an empty, safe modules directory.
  listing=$(mktemp) || {
    echo "git-repo-guard: cannot create a temporary file to scan $modules" >&2
    exit 1
  }
  if ! find "$modules" \( -type l -print0 \) -o \( -type f -name config -print0 \) >"$listing"; then
    rm -f -- "$listing"
    echo "git-repo-guard: cannot scan $modules" >&2
    exit 1
  fi
  while IFS= read -r -d '' entry; do
    if [[ -L $entry ]]; then
      problem "$entry is a symlink"
    else
      dir=$(dirname -- "$entry")
      [[ -e $dir/commondir || -L $dir/commondir ]] && problem "$dir/commondir redirects the submodule"
      check_config "$entry" "$module_allowed"
      check_hooks "$dir/hooks"
    fi
  done <"$listing"
  rm -f -- "$listing"
fi

if ((${#problems[@]})); then
  printf 'git-repo-guard: %s\n' "${problems[@]}" >&2
  exit 1
fi
