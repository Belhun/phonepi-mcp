#!/usr/bin/env bash
# Manual cookie-based (Google account) pairing for the Linux bridge.
# Usage: ./pair-google.sh /path/to/curl-or-json.txt
#   The file holds a cURL command copied from the messages.google.com/web/config
#   request, a JSON cookie map, or a {"cookies":..., "botguard_token":...} envelope.
#   It is moved into the data dir as cookies-input.txt (0600). The bridge deletes
#   it after the attempt and this script shreds the original.
#   Cookie/session values are never printed.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BIN="${PHONEPI_PAIR_BIN:-${PHONEPI_BRIDGE_BIN:-$REPO/messages-bridge/phonepi-gmessages}}"
DATA="${PHONEPI_GMESSAGES_DATA_DIR:-$HOME/.local/share/phonepi-gmessages}"
SRC="${1:?usage: pair-google.sh <file with cURL, JSON cookies, or cookies+BotGuard envelope>}"
[ -f "$SRC" ] || { echo "no such file: $SRC" >&2; exit 1; }
mkdir -p "$DATA"; chmod 700 "$DATA"
if [ -f "$DATA/session.json" ]; then
  echo "A session.json already exists in $DATA. Move it aside first if you really want to re-pair." >&2
  exit 1
fi
cleanup() {
  rm -f "$DATA/cookies-input.txt"
}
trap cleanup EXIT HUP INT TERM
umask 077
rm -f "$DATA/pair-status.json"
cp "$SRC" "$DATA/cookies-input.txt"
chmod 600 "$DATA/cookies-input.txt"
shred -u "$SRC" 2>/dev/null || rm -f "$SRC"
echo "Starting Google-account pairing. Watch for EMOJI: below, then tap that emoji in Google Messages on your phone."
export PHONEPI_GMESSAGES_DATA_DIR="$DATA"
export OPENMESSAGES_SERVE_HINT="Paired. Start the bridge with: $BIN serve"
set +e
"$BIN" pair-google 2>&1 | grep --line-buffered -viE 'cookie:|SAPISID|HSID|OSID|token|Bearer|authorization' \
  | sed -u -E 's/[A-Za-z0-9+\/=_-]{40,}/<blob>/g'
rc=${PIPESTATUS[0]}
if [ -f "$DATA/pair-status.json" ]; then
  echo "pair-status: $(sed -E 's/"error":"[^"]{200,}"/"error":"<long>"/' "$DATA/pair-status.json")"
fi
exit $rc
