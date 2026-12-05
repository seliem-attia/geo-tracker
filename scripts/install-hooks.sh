#!/usr/bin/env bash
# Points git at the repo's hooks folder so the pre-push check always runs.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git config core.hooksPath scripts/hooks
chmod +x scripts/hooks/* scripts/*.sh
echo "Hooks installed (core.hooksPath = scripts/hooks)."
