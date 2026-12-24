#!/usr/bin/env bash
# Google-account pairing with automatic browser cookie + BotGuard capture.
# Sign in to Google in the Firefox window that opens. No secrets are printed.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 "$HERE/pair-google-auto.py" "$@"
