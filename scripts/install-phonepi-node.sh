#!/usr/bin/env bash
# Identical PhonePi 1.0.30 install on HP, Dell, or box (x86-64 Linux, Node 22).
# Does not deploy to other machines. Does not print tokens. Does not enable Funnel.
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$SCRIPT_DIR/.." && pwd)
SERVER="$REPO/server"
PP="${HOME}/.phonepi"
ID="${PHONEPI_SERVER_ID:-}"

if [[ ! -f "$SERVER/package.json" ]]; then
  echo "server/package.json missing" >&2
  exit 1
fi

echo "building PhonePi server $(python3 -c 'import json; print(json.load(open("'"$SERVER"'/package.json"))["version"])' 2>/dev/null || echo '?')"
(cd "$SERVER" && npm ci && npm run build)

install -d -m 700 "$PP"
if [[ ! -f "$PP/cluster.json" ]]; then
  install -m 600 "$REPO/config/cluster.json" "$PP/cluster.json"
  echo "wrote $PP/cluster.json (no secrets)"
fi

if [[ -z "$ID" ]]; then
  echo "Set PHONEPI_SERVER_ID to hp, dell, or box in the env file before starting."
fi

if [[ ! -x "$SCRIPT_DIR/phonepi-env-check.sh" ]] || ! "$SCRIPT_DIR/phonepi-env-check.sh"; then
  echo "env/token check failed; not starting the server open."
  echo "HP/Dell env file: /etc/phonepi/env   box: $PP/env"
  echo "See docs/CLUSTER.md for the env names this build needs."
  exit 1
fi

echo "next:"
echo "  HP/Dell: $SCRIPT_DIR/install-phonepi-user-service.sh install"
echo "  box:     $SCRIPT_DIR/phonepi-watchdog.sh start"
echo "  box bot front: $SCRIPT_DIR/phonepi-failover.sh start"
echo "  any:     $SCRIPT_DIR/phonepi-cluster status"
echo "Do not run tailscale funnel. Serve stays 443 -> 127.0.0.1:11041."
