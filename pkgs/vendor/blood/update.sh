#!/usr/bin/env bash
set -euo pipefail

if (($# > 1)); then
  echo 'usage: update.sh [VERSION]' >&2
  exit 2
fi

cd "$(dirname "${BASH_SOURCE[0]}")"
version=${1:-$(curl -fsSL https://api.github.com/repos/anomalyco/blood/releases/latest | jq -er .tag_name)}
version=${version#v}

release=https://github.com/anomalyco/blood/releases/download/v$version
sums=$(curl -fsSL "$release/SHA256SUMS.txt")

digest() {
  local archive=blood-$version-$1.tar.gz sha256
  sha256=$(awk -v archive="$archive" '$2 == archive { print $1 }' <<<"$sums")
  if [[ ! $sha256 =~ ^[0-9a-f]{64}$ ]]; then
    echo "update.sh: SHA256SUMS.txt for v$version has no single digest for $archive" >&2
    return 1
  fi
  printf '%s' "$sha256"
}
arm64=$(digest linux-arm64)
x86_64=$(digest linux-x86_64)

previous=$(<source.json)
trap 'printf "%s\n" "$previous" >source.json; echo "update.sh: failed, restored source.json" >&2' ERR
jq -n --arg version "$version" --arg arm64 "$arm64" --arg x86_64 "$x86_64" \
  '{$version, packages: "", sha256: {"aarch64-linux": $arm64, "x86_64-linux": $x86_64}}' >source.json
# Nix reports the hash of a fetch that has none.
packages=$(nix build --no-link '../../..#blood.packages' 2>&1 | sed -n 's/^ *got: *//p' | head -n 1)
[[ $packages == sha256-* ]]
found=$(jq --arg packages "$packages" '.packages = $packages' source.json)
printf '%s\n' "$found" >source.json
# A machine can't build the other system's fetch, so check both downloads here.
nix store prefetch-file --expected-hash "sha256:$arm64" "$release/blood-$version-linux-arm64.tar.gz"
nix store prefetch-file --expected-hash "sha256:$x86_64" "$release/blood-$version-linux-x86_64.tar.gz"
nix build --no-link --print-build-logs '../../..#blood' '../../..#blood.tests.program'
echo "blood $version builds and passes its test on this system; commit pkgs/vendor/blood/source.json"
