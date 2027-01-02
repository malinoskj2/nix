# shellcheck shell=bash

source=$1 source_index=$2 real=$3
top=$PWD
export LC_ALL=C
printf -v tab '\t'
git() { "$real" --no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }
[[ $(git config --type=bool --get orca.reflink) == false ]] && exit
[[ $(git config --get core.autocrlf) == true || $(git config --get core.eol) == crlf ]] && exit
shopt -s dotglob nullglob
entries=(*)
[[ ${entries[*]} == .git ]] || exit
git read-tree HEAD || exit
files=()
while IFS= read -r -d "" line; do
  [[ $line == 100* ]] && files+=("${line#*"$tab"}")
done < <(@coreutils@/comm -z -12 <(git ls-files -s -z | @coreutils@/sort -z) \
  <(GIT_INDEX_FILE=$source_index git ls-files -s -z | @coreutils@/sort -z))
((${#files[@]})) || exit
declare -A converted=()
while IFS= read -r -d "" path && IFS= read -r -d "" _ && IFS= read -r -d "" value; do
  [[ $value == unspecified || $value == unset ]] || converted[$path]=1
done < <(printf "%s\0" "${files[@]}" |
  git check-attr --cached -z --stdin filter ident working-tree-encoding eol)
for path in "${files[@]}"; do
  [[ -v converted[$path] || ! -f $source/$path || -L $source/$path ]] || printf "%s\0" "$path"
done | (cd -P -- "$source" && exec @xargs@ -0 -r @coreutils@/cp --reflink=always --no-dereference \
  --parents --target-directory="$top" --) 2>/dev/null
# Without attributes, which would let a clone that only normalizes to the blob pass.
git --attr-source="$(git hash-object -t tree /dev/null)" -c core.attributesFile=/dev/null \
  update-index -q --refresh >/dev/null
