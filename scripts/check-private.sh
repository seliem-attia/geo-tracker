#!/usr/bin/env bash
# check-private.sh — blocks pushes that contain private data.
#
# The denylist (client names, project refs, internal domains …) is never part
# of this repository. It comes from one of:
#   GEO_DENYLIST       newline-separated patterns (e.g. a GitHub Actions secret)
#   GEO_DENYLIST_FILE  path to a file outside the repo (default: ~/.geo-denylist)
# One case-insensitive extended regex per line; lines starting with # are ignored.
#
# Checks: every tracked file, the staged changes, every diff in the whole
# history (a line removed later is still public in old commits) and all
# commit messages.
# Exit 1 on any hit, exit 2 if no denylist is available (fail closed).
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

patterns="$(mktemp)"
trap 'rm -f "$patterns"' EXIT

if [[ -n "${GEO_DENYLIST:-}" ]]; then
  printf '%s\n' "$GEO_DENYLIST" > "$patterns"
else
  file="${GEO_DENYLIST_FILE:-$HOME/.geo-denylist}"
  if [[ ! -f "$file" ]]; then
    echo "check-private: no denylist found (set GEO_DENYLIST or GEO_DENYLIST_FILE)." >&2
    exit 2
  fi
  cp "$file" "$patterns"
fi

# Drop comments and blank lines.
sed -i.bak -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' "$patterns" && rm -f "$patterns.bak"
if [[ ! -s "$patterns" ]]; then
  echo "check-private: denylist is empty." >&2
  exit 2
fi

hits=0

# 1) Tracked and staged files (binary files included, matched as text).
if git ls-files -z --cached | xargs -0 -r grep -I -n -i -E -f "$patterns" -- 2>/dev/null; then
  hits=1
fi

# 2) File names themselves.
if git ls-files --cached | grep -i -E -f "$patterns"; then
  hits=1
fi

# 3) Commit messages, author/committer fields and every diff of the history.
if git rev-parse --verify -q HEAD >/dev/null; then
  if git log --all --format='%H %an <%ae> %cn <%ce> %s%n%b' | grep -i -E -f "$patterns"; then
    hits=1
  fi
  if git log --all -p --format='commit %H' | grep -n -i -E -f "$patterns"; then
    hits=1
  fi
fi

if [[ "$hits" -ne 0 ]]; then
  echo "" >&2
  echo "check-private: private data found (lines above). Nothing was pushed." >&2
  exit 1
fi

echo "check-private: clean ($(wc -l < "$patterns" | tr -d ' ') patterns, $(git ls-files | wc -l | tr -d ' ') files)."
