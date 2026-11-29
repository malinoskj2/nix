# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: worktree-closeout [--into <ref>] [--delete-branch] [--require-idle] [--dry-run] <worktree>

Close out a finished Orca worktree. <worktree> is an Orca selector (path:, name:,
branch:, id:...) or a path. Its HEAD must be merged into <ref>, by default its
parent worktree's HEAD or the main checkout's branch, and it must have no
tracked changes. Its .tmp/ and untracked files are copied, never overwriting,
into the main checkout's .tmp/<worktree-name>/ (untracked files under
untracked/), except build outputs (directories with a valid CACHEDIR.TAG such
as Cargo targets, virtualenvs, node_modules, bytecode-only __pycache__), which
are deleted. Then the worktree is
removed with orca worktree rm, forced only when untracked files would block it.
--require-idle checks local worker ownership, open agents, and live terminals
before automatically removing a worker worktree.
USAGE
}

die() {
  echo "worktree-closeout: $*" >&2
  exit 1
}

into='' delete_branch='' dry_run='' checked='' selector=''
while (($#)); do
  case $1 in
    --into)
      (($# >= 2)) || die "--into needs a ref"
      into=$2
      shift 2
      ;;
    --delete-branch)
      delete_branch=1
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --require-idle)
      checked=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "unknown option $1" ;;
    *)
      [[ -z $selector ]] || die "only one worktree at a time"
      selector=$1
      shift
      ;;
  esac
done
[[ -n $selector ]] || {
  usage >&2
  exit 2
}
if [[ $selector != *:* ]]; then
  selector=path:$(realpath -e -- "$selector") || die "no such worktree path"
fi

show() {
  local -a args=(worktree show --worktree "$1")
  [[ -z $checked ]] || args+=(--environment local)
  orca-json "${args[@]}" | jq -e '.result.worktree'
}
info=$(show "$selector") || die "Orca doesn't know worktree $selector"
id=$(jq -r .id <<<"$info")
remove_selector=id:$id
if [[ -n $checked ]]; then
  remove_selector=$(jq -er '
    select(.hostId == "local" and .environment.id == "local")
    | .address.worktree | select(type == "string" and startswith("identity:"))
  ' <<<"$info") || die "cannot verify a local workspace identity for $id"
fi
path=$(jq -r .path <<<"$info")
name=$(jq -r '.displayName // empty' <<<"$info")
name=${name:-${path##*/}}
parent_id=$(jq -r '.parentWorktreeId // empty' <<<"$info")

[[ $(jq -r .isMainWorktree <<<"$info") != true ]] || die "$path is a main checkout"
[[ -d $path ]] || die "$path is missing"
git -C "$path" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "$path is not a Git worktree"
case $PWD/ in "$path"/*) die "run this from outside $path; removing it stops its sessions" ;; esac

common=$(git -C "$path" rev-parse --path-format=absolute --git-common-dir)
main=$(git -C "$path" worktree list --porcelain | sed -n '1s/^worktree //p')
[[ -n $main && $common == "$main/.git" ]] || die "can't find the main checkout for $path"

# Rebased or cherry-picked merges leave equivalent patches rather than the same commits.
merged_into() {
  local ref=$1 status patches merges
  if git -C "$path" merge-base --is-ancestor HEAD "$ref"; then
    return 0
  else
    status=$?
  fi
  [[ $status == 1 ]] || die "can't compare history in $path with $ref"
  patches=$(git -C "$path" cherry "$ref" HEAD) || die "can't compare patches in $path with $ref"
  merges=$(git -C "$path" rev-list --merges -n 1 "$ref..HEAD") || die "can't compare merges in $path with $ref"
  [[ -z $merges && $patches != '+ '* && $patches != *$'\n+ '* ]]
}

if [[ -z $into && -n $parent_id ]]; then
  if parent_path=$(show "id:$parent_id" | jq -er '.path' 2>/dev/null) &&
    [[ $(git -C "$parent_path" rev-parse --path-format=absolute --git-common-dir) == "$common" ]] &&
    parent_head=$(git -C "$parent_path" rev-parse -q --verify 'HEAD^{commit}') &&
    merged_into "$parent_head"; then
    into=$parent_head
  fi
fi
if [[ -z $into ]]; then
  into=$(git -C "$main" symbolic-ref -q HEAD) || die "main checkout $main has a detached HEAD; pass --into"
fi
git -C "$path" rev-parse -q --verify "$into^{commit}" >/dev/null || die "no such ref $into"
if ! merged_into "$into"; then
  die "$path has commits that aren't in $into:"$'\n'"$(git -C "$path" log --oneline -n 20 "$into..HEAD")"
fi
dirty=$(git -C "$path" status --porcelain --untracked-files=no)
[[ -z $dirty ]] || die "$path has uncommitted changes:"$'\n'"$dirty"

mapfile -d '' untracked < <(git -C "$path" ls-files -z --others --exclude-standard)
dest=$main/.tmp/$name

# Build outputs are deleted with the worktree, never copied: directories with a
# valid CACHEDIR.TAG (Cargo targets), virtualenvs (pyvenv.cfg beside bin/python),
# node_modules beside a package.json, and __pycache__ holding only bytecode.
build_output() {
  local dir=$1
  case ${dir##*/} in
    node_modules) [[ -f ${dir%/*}/package.json ]] ;;
    __pycache__) [[ -z $(find "$dir" -type f ! -name '*.pyc' -print -quit) ]] ;;
    *)
      if [[ -f $dir/CACHEDIR.TAG ]]; then
        [[ $(head -c 43 -- "$dir/CACHEDIR.TAG") == 'Signature: 8a477f597d28d172789f06886806bc55' ]]
      else
        [[ -f $dir/pyvenv.cfg && -x $dir/bin/python ]] && grep -q '^home *=' -- "$dir/pyvenv.cfg"
      fi
      ;;
  esac
}
build_dirs=()
while IFS= read -r dir; do
  build_output "$dir" || continue
  [[ -n $(git -C "$path" ls-files -- "${dir#"$path"/}" | head -n 1) ]] || build_dirs+=("$dir")
done < <(
  find "$path" -name .git -prune -o \( -name node_modules -o -name __pycache__ \) -type d -prune -print -o \
    -type f \( -name CACHEDIR.TAG -o -name pyvenv.cfg \) -printf '%h\n' | sort -u
)
in_build_dir() {
  local dir
  for dir in "${build_dirs[@]}"; do
    [[ $1 == "$dir"/* ]] && return 0
  done
  return 1
}

sources=() targets=()
for file in "${untracked[@]}"; do
  if ! in_build_dir "$path/$file"; then
    sources+=("$path/$file")
    targets+=("$dest/untracked/$file")
  fi
done
if [[ -d $path/.tmp ]]; then
  while IFS= read -r -d '' file; do
    if ! in_build_dir "$file"; then
      sources+=("$file")
      targets+=("$dest/${file#"$path"/.tmp/}")
    fi
  done < <(find "$path/.tmp" \( -type f -o -type l \) -print0)
fi

# Copy without overwriting, then require the copy to match what is there.
preserve() {
  local src=$1 target=$2
  mkdir -p "$(dirname -- "$target")"
  cp -a --reflink=auto --update=none -- "$src" "$target"
  if [[ -L $src ]]; then
    [[ -L $target && $(readlink -- "$src") == $(readlink -- "$target") ]]
  else
    cmp -s -- "$src" "$target"
  fi || die "$target already exists and differs; nothing was removed"
}

if [[ -n $dry_run ]]; then
  echo "worktree: $path ($id)"
  echo "merged into: $into"
  for i in "${!sources[@]}"; do
    echo "would copy: ${sources[i]} -> ${targets[i]}"
  done
  for dir in "${build_dirs[@]}"; do
    echo "would delete build output: $dir ($(du -sh -- "$dir" | cut -f1))"
  done
  exit 0
fi

for i in "${!sources[@]}"; do
  preserve "${sources[i]}" "${targets[i]}"
done
((${#sources[@]} == 0)) || echo "copied ${#sources[@]} file(s) to $dest/"
if [[ -n $checked ]]; then
  require_idle "$id" "$remove_selector"
else
  for dir in "${build_dirs[@]}"; do
    [[ -d $dir ]] || continue
    size=$(du -sh -- "$dir" | cut -f1)
    rm -rf -- "$dir" && echo "deleted build output $dir ($size)"
  done
fi

rm_args=(worktree rm --worktree "$remove_selector")
[[ -z $checked ]] || rm_args+=(--environment local)
((${#untracked[@]})) && rm_args+=(--force)
[[ -n $delete_branch ]] && rm_args+=(--delete-branch)
orca-json "${rm_args[@]}" >/dev/null || die "orca worktree rm failed; the copies in $dest remain"
echo "removed $path"
