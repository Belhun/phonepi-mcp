#!/usr/bin/env bash
# Start or stop the loopback send gateway (127.0.0.1:11044).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
PIDFILE="${PHONEPI_SEND_GATEWAY_PIDFILE:-$HOME/.phonepi/send-gateway.pid}"
LOG="${PHONEPI_SEND_GATEWAY_LOG:-$HOME/.phonepi/send-gateway.log}"
PORT="${PHONEPI_SEND_GATEWAY_PORT:-11044}"
cmd="${1:-start}"

running() {
  [[ -f "$PIDFILE" ]] || return 1
  local pid
  pid=$(cat "$PIDFILE" 2>/dev/null || true)
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

case "$cmd" in
  start)
    if running; then
      echo "send gateway already running"
      exit 0
    fi
    mkdir -p "$(dirname "$PIDFILE")"
    if [[ ! -f "$REPO/server/dist/send-gateway-cli.js" ]]; then
      (cd "$REPO/server" && npm ci --silent && npm run build --silent)
    fi
    nohup node "$REPO/server/dist/send-gateway-cli.js" >>"$LOG" 2>&1 &
    echo $! > "$PIDFILE"
    chmod 600 "$PIDFILE"
    echo "send gateway started on 127.0.0.1:${PORT}"
    ;;
  stop)
    if running; then
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
    fi
    rm -f "$PIDFILE"
    echo "send gateway stopped"
    ;;
  status)
    if running; then echo running; else echo stopped; exit 1; fi
    ;;
  *)
    echo "usage: $0 start|stop|status" >&2
    exit 2
    ;;
esac
