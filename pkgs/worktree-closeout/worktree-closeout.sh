# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: worktree-closeout [--into <ref>] [--delete-branch] [--dry-run]
                         [--skip-idle-check] [--allow-uninspectable]
                         [--discard-ignored] <worktree>

Close out a finished Orca worktree. <worktree> is an Orca selector (path:, name:,
branch:, id:...) or a path. Its HEAD must be merged into <ref>, by default its
parent worktree's HEAD or the main checkout's branch, and it must have no
tracked changes. Its .tmp/ and untracked files are copied, never overwriting,
into the main checkout's .tmp/<worktree-name>/ (untracked files under
untracked/), except build outputs (directories with a valid CACHEDIR.TAG such
as Cargo targets, virtualenvs, node_modules, bytecode-only __pycache__), which
are deleted. Ignored files outside .tmp/ and directories the caller can't
read, enter or write anywhere in the checkout block closeout before anything
is copied or removed; --dry-run lists them and exits 1. Move ignored files
into .tmp/ to keep them, or pass --discard-ignored to delete them with the
worktree; make directories writable with chmod -R u+rwX. Live Orca agents and
attached terminals block closeout. Supervised workers must have settled,
exited and been released by Orca. Retry after automatic release. Closeout
never clears keep-open or stops processes. The worktree is moved aside and
its copies are verified before Git removes the quarantined checkout, forced
only when untracked files would block removal. Processes are checked during
--dry-run, before moving the checkout and again in quarantine.
The process scan skips and counts unreadable processes with other
UIDs. For the caller's UID, permission errors block closeout unless the
process clearly predates the worktree or is an isolated passt/pasta network
helper with no checkout file options. --skip-idle-check is accepted for
compatibility and no longer bypasses the safety checks.
--allow-uninspectable skips unreadable entries for the caller's UID even
when a process may still hold checkout files. Readable references still
block removal.
A refusal before Git removal triggers a restoration attempt.
SIGKILL can leave the checkout in quarantine, and a partial Git removal can
leave only the preserved backups and any files Git had yet to delete.
USAGE
}

die() {
  echo "worktree-closeout: $*" >&2
  exit 1
}

# A sandbox can swap a FIFO in for a file after it was checked, and opening one blocks.
# Without --foreground, timeout moves the command out of the terminal's process group, and
# Ctrl-C would leave it running.
bounded() {
  if [[ -t 0 || -t 1 || -t 2 ]]; then
    timeout --foreground --kill-after=5 "$1" "${@:2}"
  else
    timeout --kill-after=5 "$1" "${@:2}"
  fi
}

into='' delete_branch='' dry_run='' allow_uninspectable='' discard_ignored='' selector=''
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
    --skip-idle-check)
      shift
      ;;
    --allow-uninspectable)
      allow_uninspectable=1
      shift
      ;;
    --discard-ignored)
      discard_ignored=1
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
  orca-json worktree show --worktree "$1" --environment local | jq -e '.result.worktree'
}
info=$(show "$selector") || die "Orca doesn't know worktree $selector"
id=$(jq -r .id <<<"$info")
path=$(jq -r .path <<<"$info")
name=$(jq -r '.displayName // empty' <<<"$info")
name=${name:-${path##*/}}
parent_id=$(jq -r '.parentWorktreeId // empty' <<<"$info")
identity=$(jq -r '.address.worktree // empty' <<<"$info")

[[ $(jq -r .isMainWorktree <<<"$info") != true ]] || die "$path is a main checkout"
[[ -d $path ]] || die "$path is missing"
# Sandboxes write worktrees and their main checkouts, so git never runs here with their config.
repo_id=$(jq -r '.repoId // empty' <<<"$info")
[[ -n $repo_id ]] || die "Orca names no project for $path"
repo=$(orca-json repo show --repo "id:$repo_id" --environment local | jq -er '.result.repo.path') ||
  die "Orca doesn't know the project of $path"
main=$(safe-git --main "$repo" --main-of "$path") || die "$path is not a worktree of $repo"
admin=$(safe-git --main "$main" --bare -C "$path" rev-parse --absolute-git-dir) || die "can't find the Git directory of $path"
# worktree move and remove read the worktree's index, where a sandbox can swap in a FIFO.
check_index() {
  [[ ! -e $admin/index && ! -L $admin/index ]] || [[ -f $admin/index && ! -L $admin/index ]] ||
    die "$admin/index is not a regular file"
}
[[ $main != "$(realpath -e -- "$path")" ]] || die "$path is a main checkout"
case $PWD/ in "$path"/*) die "run this from outside $path; removing it stops its sessions" ;; esac
original=$path

worker_snapshot=''
check_workers() {
  local snapshot
  snapshot=$(bounded 60 node "$WORKTREE_CLOSEOUT_WORKERS" <<<"$info") ||
    die "cannot verify Orca worker accounting for $original"
  [[ -n $snapshot && (-z $worker_snapshot || $snapshot == "$worker_snapshot") ]] ||
    die "Orca worker inventory changed for $original"
  worker_snapshot=$snapshot
}

check_idle() {
  local attached_count ps_json agent_json current
  [[ $identity == identity:* && $(jq -r '.hostId' <<<"$info") == local ]] ||
    die "can't verify the local Orca identity for $path"
  check_workers
  current=$(show "$identity") || die "lost the Orca identity for $original"
  jq -e --argjson before "$info" '
    def identity: {id, path, repoId, hostId, instanceId, isMainWorktree, worktree: .address.worktree,
                   orchestrationRunId, taskId, lineage, workspaceLineage};
    identity == ($before | identity)
  ' <<<"$current" >/dev/null || die "Orca identity changed for $original"
  orca-json terminal list --limit 1 --worktree "$identity" --environment local |
    jq -e '
      .ok == true and .result.truncated == false and
      (.result.hostScope.hostIds | index("local")) != null and
      (.result.hostScope.omittedHostIds | type == "array" and index("local") == null) and
      (.result.terminals | type == "array" and length == 0)
    ' >/dev/null || die "attached Orca terminals or unavailable terminal inventory for $path"

  # Sidebar-hidden worktrees (for example externalWorktreeVisibility: "hide") are omitted
  # from worktree ps, so fall back to agent list --worktree, which includes hidden checkouts.
  if ps_json=$(orca-json worktree ps --limit 10000 --environment local) &&
    attached_count=$(
      jq -er --arg id "$id" '
        select(.ok == true and (.result.worktrees | type == "array"))
        | [.result.worktrees[] | select(.worktreeId == $id and .hostId == "local")]
        | select(length == 1 and (.[0].agents | type == "array"))
        | .[0].agents
        | map(select(.state | IN("done", "exited", "failed", "completed", "succeeded", "stopped", "abandoned") | not))
        | length
      ' <<<"$ps_json"
    ); then
    :
  elif agent_json=$(orca-json agent list --worktree "$identity" --environment local) &&
    attached_count=$(
      jq -er --arg id "$id" '
        select(
          .ok == true and
          .result.truncated == false and
          (.result.hostScope.hostIds | type == "array" and index("local") != null) and
          (.result.hostScope.omittedHostIds | type == "array" and index("local") == null) and
          (.result.agents | type == "array") and
          (.result.agents | all(.worktreeId == $id and (.hostId == null or .hostId == "local")))
        )
        | .result.agents
        | map(select(.state | IN("done", "exited", "failed", "completed", "succeeded", "stopped", "abandoned") | not))
        | length
      ' <<<"$agent_json"
    ); then
    :
  else
    die "can't verify agents for $path because neither worktree ps nor agent list returned its local agent inventory"
  fi
  [[ $attached_count == 0 ]] || die "attached Orca agents for $path"
}
check_idle

# Rebased or cherry-picked merges leave equivalent patches rather than the same commits.
merged_into() {
  local ref=$1 status patches merges
  if safe-git --main "$main" -C "$path" merge-base --is-ancestor HEAD "$ref"; then
    return 0
  else
    status=$?
  fi
  [[ $status == 1 ]] || die "can't compare history in $path with $ref"
  patches=$(safe-git --main "$main" -C "$path" cherry "$ref" HEAD) || die "can't compare patches in $path with $ref"
  merges=$(safe-git --main "$main" -C "$path" rev-list --merges -n 1 "$ref..HEAD") || die "can't compare merges in $path with $ref"
  [[ -z $merges && $patches != '+ '* && $patches != *$'\n+ '* ]]
}

if [[ -z $into && -n $parent_id ]]; then
  if parent_path=$(show "id:$parent_id" | jq -er '.path' 2>/dev/null) &&
    safe-git --main "$main" --main-of "$parent_path" >/dev/null 2>&1 &&
    parent_head=$(safe-git --main "$main" -C "$parent_path" rev-parse -q --verify 'HEAD^{commit}') &&
    merged_into "$parent_head"; then
    into=$parent_head
  fi
fi
if [[ -z $into ]]; then
  into=$(safe-git --main "$main" -C "$main" symbolic-ref -q HEAD) || die "main checkout $main has a detached HEAD; pass --into"
fi
safe-git --main "$main" -C "$path" rev-parse -q --verify "$into^{commit}" >/dev/null || die "no such ref $into"
head=$(safe-git --main "$main" -C "$path" rev-parse --verify HEAD) || die "can't read HEAD in $path"
if ! merged_into "$into"; then
  die "$path has commits that aren't in $into:"$'\n'"$(safe-git --main "$main" -C "$path" log --oneline -n 20 "$into..HEAD")"
fi
check_tracked() {
  local dirty
  dirty=$(safe-git --main "$main" -C "$path" status --porcelain --untracked-files=no --ignore-submodules=all) || die "can't check tracked files in $path"
  [[ -z $dirty ]] || die "$path has uncommitted changes:"$'\n'"$dirty"
  [[ $(safe-git --main "$main" -C "$path" rev-parse --verify HEAD) == "$head" ]] || die "HEAD changed in $path; run closeout again"
}
check_tracked

scratch=$(mktemp -d)
quarantine=''
cleanup() {
  local status=$? other_uid_count skipped_processes
  if [[ -n $quarantine ]]; then
    if [[ -d $quarantine/checkout ]]; then
      if ! mv -T --no-copy --update=none-fail -- "$quarantine/checkout" "$original"; then
        echo "worktree-closeout: couldn't restore $original; the checkout remains at $quarantine/checkout" >&2
        status=1
      elif safe-git --main "$main" -C "$main" worktree repair -- "$original" >"$scratch/repair.log" 2>&1; then
        # The atomic move restores the files first. Git then fixes the expected stale link.
        sed '/^repair: gitdir incorrect: /d' "$scratch/repair.log" >&2
      else
        cat "$scratch/repair.log" >&2
        echo "worktree-closeout: files restored to $original; Git registration needs repair" >&2
        status=1
      fi
    fi
    rmdir -- "$quarantine" 2>/dev/null || true
  fi
  if [[ -s $scratch/skipped-processes ]] && sort -nu "$scratch/skipped-processes" >"$scratch/unique-skips"; then
    # The scanner emits bare PIDs for processes owned by another user.
    other_uid_count=$(grep -cE '^[0-9]+$' "$scratch/unique-skips" || true)
    if ((other_uid_count > 0)); then
      echo "worktree-closeout: skipped unreadable entries for $other_uid_count processes with other UIDs"
    fi
    if skipped_processes=$(sed -n '/ /p' "$scratch/unique-skips" | paste -sd ' ' -) && [[ -n $skipped_processes ]]; then
      echo "worktree-closeout: skipped unreadable processes: $skipped_processes"
    fi
  fi
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

inventory() {
  local stage=$1
  safe-git --main "$main" -C "$path" ls-files -z --others --exclude-standard | sort -z >"$scratch/$stage.untracked" ||
    die "can't list untracked files in $path"
  if [[ -d $path/.tmp || -L $path/.tmp ]]; then
    (cd -- "$path" && find .tmp -type d \( ! -readable -o ! -executable \) -prune -o \( -type f -o -type l \) -print0) | sort -z >"$scratch/$stage.tmp" ||
      die "can't list files in $path/.tmp"
  else
    : >"$scratch/$stage.tmp"
  fi
  safe-git --main "$main" -C "$path" ls-files -z --ignored --others --exclude-standard --directory --no-empty-directory |
    sort -z >"$scratch/$stage.ignored" || die "can't list ignored files in $path"
  # Git removal can't empty a directory it can't read, enter or write.
  (cd -- "$path" && find . -type d \( ! -readable -o ! -executable \) -prune -print0 -o -type d ! -writable -print0) |
    sort -z >"$scratch/$stage.readonly" || die "can't scan $path for read-only directories"
}
inventory before
mapfile -d '' untracked <"$scratch/before.untracked"
dest=$main/.tmp/$name

# Build outputs are deleted with the worktree, never copied: directories with a
# valid CACHEDIR.TAG (Cargo targets), virtualenvs (pyvenv.cfg beside bin/python),
# node_modules beside a package.json, and __pycache__ holding only bytecode.
build_output() {
  local dir=$1 non_bytecode
  case ${dir##*/} in
    node_modules) [[ -f ${dir%/*}/package.json ]] ;;
    __pycache__)
      non_bytecode=$(find "$dir" -type f ! -name '*.pyc' -print -quit) || die "can't inspect $dir"
      [[ -z $non_bytecode ]]
      ;;
    *)
      if [[ -f $dir/CACHEDIR.TAG ]]; then
        [[ $(bounded 10 head -c 43 -- "$dir/CACHEDIR.TAG") == 'Signature: 8a477f597d28d172789f06886806bc55' ]]
      else
        [[ -f $dir/pyvenv.cfg && -x $dir/bin/python ]] && bounded 10 grep -q '^home *=' -- "$dir/pyvenv.cfg"
      fi
      ;;
  esac
}
build_dirs=()
find "$path" -name .git -prune -o -type d \( ! -readable -o ! -executable \) -prune -o \( -name node_modules -o -name __pycache__ \) -type d -prune -print0 -o \
  -type f \( -name CACHEDIR.TAG -o -name pyvenv.cfg \) -printf '%h\0' | sort -zu >"$scratch/build-dirs" ||
  die "can't scan for build outputs in $path"
while IFS= read -r -d '' dir; do
  build_output "$dir" || continue
  tracked=$(safe-git --main "$main" -C "$path" --literal-pathspecs ls-files -- "${dir#"$path"/}") || die "can't check tracked files in $dir"
  [[ -n $tracked ]] || build_dirs+=("$dir")
done <"$scratch/build-dirs"
in_build_dir() {
  local dir
  for dir in "${build_dirs[@]}"; do
    [[ $1 == "$dir"/* ]] && return 0
  done
  return 1
}

# .tmp/ is preserved whole, and build outputs are regenerable and deleted anyway.
is_build_dir() {
  local dir
  for dir in "${build_dirs[@]}"; do
    [[ $1 == "$dir" ]] && return 0
  done
  return 1
}
ignored=()
while IFS= read -r -d '' file; do
  file=${file%/}
  [[ $file == .tmp || $file == .tmp/* ]] && continue
  is_build_dir "$path/$file" || in_build_dir "$path/$file" || ignored+=("$file")
done <"$scratch/before.ignored"
mapfile -d '' readonly_dirs <"$scratch/before.readonly"
blockers=()
if [[ -z $discard_ignored ]]; then
  for file in "${ignored[@]}"; do
    blockers+=("ignored outside .tmp/: $path/$file")
  done
fi
for dir in "${readonly_dirs[@]}"; do
  blockers+=("read-only directory: $path/${dir#./}")
done
refuse_blockers() {
  local blocker
  for blocker in "${blockers[@]}"; do
    echo "worktree-closeout: $blocker" >&2
  done
  die "refusing to close out $path; nothing was copied or removed. Move ignored files you want into .tmp/ (or pass --discard-ignored to delete them) and make directories writable with chmod -R u+rwX"
}

sources=() targets=()
for file in "${untracked[@]}"; do
  if ! in_build_dir "$path/$file"; then
    sources+=("$file")
    targets+=("$dest/untracked/$file")
  fi
done
while IFS= read -r -d '' file; do
  if ! in_build_dir "$path/$file"; then
    sources+=("$file")
    targets+=("$dest/${file#.tmp/}")
  fi
done <"$scratch/before.tmp"

# The backup can already exist from an earlier attempt.
matches_copy() {
  local src=$1 target=$2 source_value target_value
  if [[ -L $src ]]; then
    source_value=$(readlink -- "$src" && printf '.') || return 1
    target_value=$(readlink -- "$target" && printf '.') || return 1
  else
    [[ -f $src && -f $target && ! -L $target ]] || return 1
    source_value=$(stat -c '%s' -- "$src") || return 1
    target_value=$(stat -c '%s' -- "$target") || return 1
    [[ $source_value == "$target_value" ]] || return 1
    source_value=$(bounded 3600 sha256sum -- "$src" | cut -d' ' -f1) || return 1
    target_value=$(bounded 3600 sha256sum -- "$target" | cut -d' ' -f1) || return 1
  fi
  [[ $source_value == "$target_value" ]]
}

worktree_birth=$(stat -c %W -- "$path/.git") || worktree_birth=0
clock_ticks=$(getconf CLK_TCK) || clock_ticks=''
check_processes() {
  node "$WORKTREE_CLOSEOUT_PROC_SCAN" "$path" "$original" "$worktree_birth" "$clock_ticks" "$allow_uninspectable" >>"$scratch/skipped-processes" ||
    die "process scan blocked removal of $original"
}

if [[ -n $dry_run ]]; then
  echo "worktree: $path ($id)"
  echo "merged into: $into"
  for i in "${!sources[@]}"; do
    echo "would copy: $path/${sources[i]} -> ${targets[i]}"
  done
  for dir in "${build_dirs[@]}"; do
    echo "would delete build output: $dir ($(du -sh -- "$dir" | cut -f1))"
  done
  if [[ -n $discard_ignored ]]; then
    for file in "${ignored[@]}"; do
      echo "would delete ignored: $path/$file"
    done
  fi
  for blocker in "${blockers[@]}"; do
    echo "would refuse: $blocker"
  done
  ((${#blockers[@]} == 0)) || exit 1
  check_processes
  exit 0
fi
((${#blockers[@]} == 0)) || refuse_blockers

for i in "${!sources[@]}"; do
  mkdir -p "$(dirname -- "${targets[i]}")"
  bounded 3600 cp -aT --reflink=auto --update=none -- "$path/${sources[i]}" "${targets[i]}" ||
    die "can't copy $path/${sources[i]}"
done

# Even a restored move can cost Orca the original workspace lineage.
check_processes
check_idle
quarantine=$(mktemp -d -- "$path.closeout.XXXXXXXX")
check_index
safe-git --main "$main" -C "$main" worktree move -- "$path" "$quarantine/checkout" || die "can't quarantine $path"
path=$quarantine/checkout
check_processes
# The original identity can disappear from worktree show after the move.
# Recheck its Dispatches before the final file inventory and verification.
check_workers
check_tracked
inventory after
for list in untracked tmp ignored readonly; do
  cmp -s -- "$scratch/before.$list" "$scratch/after.$list" ||
    die "file inventory changed in $original; nothing was removed"
done
for i in "${!sources[@]}"; do
  matches_copy "$path/${sources[i]}" "${targets[i]}" ||
    die "$original/${sources[i]} no longer matches ${targets[i]}; nothing was removed"
done
((${#sources[@]} == 0)) || echo "preserved ${#sources[@]} file(s) in $dest/"

branch=''
if [[ -n $delete_branch ]]; then
  branch=$(safe-git --main "$main" -C "$path" symbolic-ref --quiet HEAD) || [[ $? == 1 ]] || die "can't read branch in $path"
fi

# Orca identifies worktrees by path. Its removal cannot act on this renamed
# checkout, but Git's registration was updated by worktree move.
# Tracked and untracked files were checked and backed up above; without --force, git would
# run status inside the checkout.
check_processes
check_index
safe-git --main "$main" --timeout 3600 -C "$main" worktree remove --force -- "$path" ||
  die "Git removal failed and may have partially removed the checkout. The backups in $dest remain."
[[ ! -e $path && ! -L $path ]] || die "Git reported removal but $path still exists"
if [[ -n $branch ]] && ! safe-git --main "$main" -C "$main" branch -d -- "${branch#refs/heads/}"; then
  echo "worktree-closeout: removed the worktree and kept branch ${branch#refs/heads/}" >&2
fi
echo "removed $original"
