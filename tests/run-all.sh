#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
environment=$(nix --extra-experimental-features 'nix-command flakes' build \
  --no-link --print-out-paths "$ROOT#test-environment")
source "$environment"

if [ "$#" -gt 0 ]; then exec bash "$ROOT/tests/hct-suite.sh" "$@"; fi

result=0
for suite in public-text store rex-json-render hct-suite; do
  bash "$ROOT/tests/$suite.sh" || {
    printf 'FAIL: %s\n' "$suite" >&2
    result=1
  }
done
exit "$result"
