#!/bin/bash
# Cursor hook entry: resolve this script's directory so the runner cwd cannot
# miss the Python policy (empty stdout + failClosed blocks every shell).
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1
DIR="$(cd "$(dirname "$0")" && pwd)"
exec python3 "$DIR/protect-workspace.py"
