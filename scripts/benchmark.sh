#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL_BIN="$SCRIPT_DIR/../node_modules/.bin/autocannon"

TARGET_URL="${1:-http://127.0.0.1:3000/gh}"
CONNECTIONS="${CONNECTIONS:-300}"
DURATION="${DURATION:-15}"
PIPELINING="${PIPELINING:-10}"

if [ -x "$LOCAL_BIN" ]; then
  AUTOCANNON=("$LOCAL_BIN")
else
  AUTOCANNON=(npx --yes autocannon)
fi

"${AUTOCANNON[@]}" -c "$CONNECTIONS" -d "$DURATION" -p "$PIPELINING" "$TARGET_URL"
