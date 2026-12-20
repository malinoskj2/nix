#!/usr/bin/env bash

remote=${1:-}
url=${2:-}

refuse() {
  printf 'betterleaks pre-push: %s; push refused\n' "$1" >&2
  exit 1
}

command -v betterleaks >/dev/null 2>&1 || refuse "betterleaks is not installed"

# Capture raw stdin so the exact ref list can be replayed to git-lfs after scanning.
stdin_refs=$(
  cat
  printf .
)
stdin_refs=${stdin_refs%.}

updates=()
while read -r local_ref local_oid remote_ref remote_oid || [[ -n ${local_ref:-} ]]; do
  [[ -n ${local_oid:-} ]] || continue
  [[ $local_oid =~ ^0+$ ]] && continue
  updates+=("$local_ref $local_oid $remote_ref $remote_oid")
done < <(printf '%s' "$stdin_refs")

if ((${#updates[@]})); then
  if [[ -n ${BETTERLEAKS_PUSH_BYPASS:-} ]]; then
    git_dir=$(git rev-parse --git-common-dir) || refuse "cannot find the repository to log the bypass"
    log="$git_dir/betterleaks-push-bypass.log"
    {
      printf '%s\tuser=%s\thost=%s\tcwd=%s\tremote=%s\turl=%s\treason=%s\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(id -un)" "$(uname -n)" "$PWD" "$remote" "$url" \
        "$BETTERLEAKS_PUSH_BYPASS"
      printf '\t%s\n' "${updates[@]}"
    } >>"$log" || refuse "cannot write the bypass log $log"
    printf 'betterleaks pre-push: scan BYPASSED (%s), logged to %s\n' "$BETTERLEAKS_PUSH_BYPASS" "$log" >&2
  else
    # Remote-tracking refs mark what the remote already has; a URL or an odd name excludes nothing.
    exclude=()
    if [[ $remote =~ ^[A-Za-z0-9._-]+$ ]] && git config --get "remote.$remote.url" >/dev/null 2>&1; then
      exclude=(--not "--remotes=$remote")
    fi

    scanned=0
    for update in "${updates[@]}"; do
      read -r local_ref local_oid remote_ref remote_oid <<<"$update"
      if [[ ! $remote_oid =~ ^0+$ ]] && git cat-file -e "$remote_oid^{commit}" 2>/dev/null; then
        range=("$remote_oid..$local_oid")
      else
        range=("$local_oid" "${exclude[@]}")
      fi

      count=$(git rev-list --count "${range[@]}") || refuse "cannot list the commits for $local_ref"
      ((count)) || continue

      printf 'betterleaks pre-push: scanning %s commit(s) for %s -> %s\n' "$count" "$local_ref" "$remote_ref" >&2
      betterleaks git --no-banner --config @config@ --redact --verbose --log-level warn --log-opts="${range[*]}" . >&2 ||
        refuse "betterleaks found secrets or failed in $local_ref -> $remote_ref (status $?)"
      scanned=$((scanned + count))
    done

    ((scanned == 0)) || printf 'betterleaks pre-push: %s commit(s) clean\n' "$scanned" >&2
  fi
fi

attributes_use_lfs() {
  local attr_re='^[[:space:]]*[^#[:space:]].*[[:space:]]filter=lfs([[:space:]]|$)'
  local top git_common_dir
  if top=$(git rev-parse --show-toplevel 2>/dev/null) &&
    [[ -f $top/.gitattributes ]] &&
    grep -Eq "$attr_re" "$top/.gitattributes"; then
    return 0
  fi
  if git_common_dir=$(git rev-parse --git-common-dir 2>/dev/null) &&
    [[ -f $git_common_dir/info/attributes ]] &&
    grep -Eq "$attr_re" "$git_common_dir/info/attributes"; then
    return 0
  fi
  git grep --no-textconv -q -E "$attr_re" -- ':(glob)**/.gitattributes' 2>/dev/null
}

has_lfs_objects() {
  local git_common_dir
  git_common_dir=$(git rev-parse --git-common-dir 2>/dev/null) &&
    [[ -d $git_common_dir/lfs/objects ]] &&
    [[ -n $(find "$git_common_dir/lfs/objects" -type f -print -quit 2>/dev/null) ]]
}

repo_uses_lfs() {
  attributes_use_lfs || has_lfs_objects || [[ -n $(git lfs ls-files 2>/dev/null || true) ]]
}

if [[ -n $stdin_refs ]]; then
  if [[ -n ${ORCA_HOST_GIT_PRE_PUSH_COUNT:-} ]]; then
    # orca-host-git runs on the host against sandbox-writable repos; git-lfs executes
    # lfs.customtransfer.*.path from .git/config, so never invoke it there.
    if [[ -z ${GIT_LFS_SKIP_PUSH:-} ]] && (attributes_use_lfs || has_lfs_objects); then
      refuse "Git LFS push is disabled in orca-host-git (git-lfs reads untrusted repo config); push from a shell instead"
    fi
  elif command -v git-lfs >/dev/null 2>&1 && repo_uses_lfs; then
    git lfs pre-push "$@" < <(printf '%s' "$stdin_refs")
  fi
fi
