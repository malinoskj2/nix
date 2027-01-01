#!/usr/bin/env bash
set -euo pipefail

if (($# > 1)); then
  echo 'usage: update.sh [VERSION]' >&2
  exit 2
fi

cd "$(dirname "${BASH_SOURCE[0]}")"
version=${1:-$(curl -fsSL https://api.github.com/repos/anomalyco/blood/releases/latest | jq -er .tag_name)}
version=${version#v}

archive=blood-$version-linux-x86_64.tar.gz
sums=$(curl -fsSL "https://github.com/anomalyco/blood/releases/download/v$version/SHA256SUMS.txt")
sha256=$(awk -v archive="$archive" '$2 == archive { print $1 }' <<<"$sums")
if [[ ! $sha256 =~ ^[0-9a-f]{64}$ ]]; then
  echo "update.sh: SHA256SUMS.txt for v$version has no single digest for $archive" >&2
  exit 1
fi

previous=$(<source.json)
trap 'printf "%s\n" "$previous" >source.json; echo "update.sh: failed, restored source.json" >&2' ERR
jq -n --arg version "$version" --arg sha256 "$sha256" '{$version, $sha256}' >source.json
nix build --no-link --print-build-logs '../../..#blood' '../../..#blood.tests.program'
echo "blood $version builds and passes its test; commit pkgs/vendor/blood/source.json"
