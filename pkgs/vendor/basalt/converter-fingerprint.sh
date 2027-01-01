#!/usr/bin/env bash
set -euo pipefail
cd "$1"
{
  find tools -maxdepth 1 -type f -name '*.py' ! -name 'test_*'
  find tools/convert -type f ! -name 'test_*' ! -path 'tools/convert/testdata/*'
  find data/draft-vocab -type f
} | LC_ALL=C sort | xargs -d '\n' sha256sum | sha256sum | cut -c1-16
