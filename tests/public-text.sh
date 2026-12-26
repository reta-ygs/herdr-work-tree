#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C.UTF-8

cd "$(dirname "$0")/.."
found=0

check() {
  local rule=$1 pattern=$2 allowed=${3:-'(?!)'} file line text status
  local -a files
  mapfile -d '' -t files < <(git ls-files -z)
  [ "${#files[@]}" -gt 0 ] || { printf 'public-text: no tracked files\n' >&2; exit 2; }
  status=0
  matches=$(grep -PnoHI --null -e "$pattern" -- "${files[@]}" | tr '\0' '\t') || status=$?
  [ "$status" -le 1 ] || { printf 'public-text: %s could not be checked\n' "$rule" >&2; exit 2; }
  while IFS=$'\t' read -r file text; do
    [ -n "$file" ] || continue
    line=${text%%:*}
    grep -Pq -e "$allowed" <<<"${text#*:}" && continue
    printf '%s:%s  %s\n' "$file" "$line" "$rule"
    found=1
  done <<<"$matches"
  while IFS= read -r -d '' file; do
    grep -Pq -e "$pattern" <<<"$file" || continue
    printf '%s  %s in the file name\n' "$file" "$rule"
    found=1
  done < <(git ls-files -z)
}

check private-key '-----BEGIN [A-Z ]*PRIVATE KEY'
check token '\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abeprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|lin_(?:api|oauth)_[A-Za-z0-9]{20,}|tskey-[a-z]+-[A-Za-z0-9-]{10,})'
check cloud-account '\barn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:[0-9]{12}\b'
check email '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b' '@(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)|[a-z0-9-]+\.(?:test|invalid|example))$|^(?:git|user)@github\.com$'
check home-folder '(?<![A-Za-z0-9_.~}-])/(?:home|Users)/[A-Za-z0-9._-]+' '^/(?:home|Users)/(?:alice|bob|me|user)$'
check private-address '(?<![0-9.])(?:10\.[0-9]{1,3}|192\.168|172\.(?:1[6-9]|2[0-9]|3[01])|100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\.[0-9]{1,3}\.[0-9]{1,3}(?![0-9.])'
check tailnet '\b[a-z0-9-]+\.ts\.net\b'
check workspace '(?i)\bhttps://(?!(?:api|files|app)\.)[a-z0-9-]+\.slack\.com\b|\blinear\.app/[a-z0-9-]+/(?:issue|project)\b' '(?i)//(?:example|acme|enterprise|x)\.slack\.com$|linear\.app/(?:example|acme|beta)/'

[ "$found" -eq 0 ] || exit 1
printf 'PASS: no text that must stay private by its form\n'
