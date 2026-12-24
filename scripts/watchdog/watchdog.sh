#!/bin/bash
# phonepi-gmessages stream-drop watchdog (run by the systemd timer every 2 min).
# Restarts the bridge if /api/status is unreachable or connected != true, or if the
# journal since the service start shows "Stopped reading data from server" after the
# latest "Listen recovered". Cooldowns: skip if the bridge started < 2 min ago;
# >= 5 min between watchdog restarts. Never prints secrets.
#
# Env / defaults:
#   PHONEPI_BRIDGE_UNIT              phonepi-gmessages
#   OPENMESSAGES_PORT                11042
#   PHONEPI_STATUS_URL               http://127.0.0.1:$OPENMESSAGES_PORT/api/status
#   PHONEPI_TEXTING_OWNER_FILE       $HOME/.phonepi/texting-owner
#   PHONEPI_WATCHDOG_OWNER           if set, skip unless the owner file matches
#   PHONEPI_WATCHDOG_STATE           /run/phonepi-gmessages-watchdog.last
#   PHONEPI_WATCHDOG_MIN_UPTIME      120
#   PHONEPI_WATCHDOG_MIN_BETWEEN     300
set -u
UNIT="${PHONEPI_BRIDGE_UNIT:-phonepi-gmessages}"
PORT="${OPENMESSAGES_PORT:-11042}"
STATUS_URL="${PHONEPI_STATUS_URL:-http://127.0.0.1:${PORT}/api/status}"
OWNER_FILE="${PHONEPI_TEXTING_OWNER_FILE:-}"
OWNER_WANT="${PHONEPI_WATCHDOG_OWNER:-}"
STATE="${PHONEPI_WATCHDOG_STATE:-/run/phonepi-gmessages-watchdog.last}"
MIN_UPTIME="${PHONEPI_WATCHDOG_MIN_UPTIME:-120}"
MIN_BETWEEN="${PHONEPI_WATCHDOG_MIN_BETWEEN:-300}"
TAG="${PHONEPI_WATCHDOG_TAG:-phonepi-gmessages-watchdog}"

log() { logger -t "$TAG" -- "$*" 2>/dev/null || echo "$TAG: $*"; }

if [[ -n "$OWNER_WANT" ]]; then
  if [[ -z "$OWNER_FILE" ]]; then
    if [[ -z "${HOME:-}" ]]; then
      log "skip: HOME and PHONEPI_TEXTING_OWNER_FILE are unset"
      exit 0
    fi
    OWNER_FILE="$HOME/.phonepi/texting-owner"
  fi
  owner=$(python3 -c 'import json,sys
try:
    raw=open(sys.argv[1]).read().strip()
    try: print(json.loads(raw).get("owner",""))
    except Exception: print(raw)
except Exception: print("")' "$OWNER_FILE" 2>/dev/null)
  if [ "$owner" != "$OWNER_WANT" ]; then
    log "skip: texting owner is not $OWNER_WANT"
    exit 0
  fi
fi

enabled=$(systemctl is-enabled "$UNIT" 2>/dev/null || true)
if [ "$enabled" != "enabled" ]; then
  log "skip: $UNIT is not enabled ($enabled)"
  exit 0
fi

now=$(date +%s)
active=$(systemctl show "$UNIT" -p ActiveState --value 2>/dev/null)
reason=""

if [ "$active" != "active" ]; then
  reason="$UNIT is $active"
  started=0
else
  ts=$(systemctl show "$UNIT" -p ActiveEnterTimestamp --value 2>/dev/null)
  started=$(date -d "$ts" +%s 2>/dev/null || echo 0)
  status=$(curl -s -m 5 "$STATUS_URL" 2>/dev/null || true)
  connected=$(printf '%s' "$status" | python3 -c 'import json,sys
try: print("true" if json.load(sys.stdin).get("connected") is True else "false")
except Exception: print("unreachable")' 2>/dev/null || echo unreachable)
  if [ "$connected" = "unreachable" ]; then
    reason="/api/status unreachable"
  elif [ "$connected" != "true" ]; then
    reason="/api/status connected != true"
  fi
  if [ -z "$reason" ] && [ "$connected" != "true" ] && [ "$started" -gt 0 ]; then
    jrnl=$(journalctl -u "$UNIT" --since "@$started" --no-pager -o cat 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g')
    last_stop=$(printf '%s\n' "$jrnl" | grep -n 'Stopped reading data from server' | tail -1 | cut -d: -f1)
    last_rec=$(printf '%s\n' "$jrnl" | grep -n 'Listen recovered' | tail -1 | cut -d: -f1)
    if [ -n "$last_stop" ] && { [ -z "$last_rec" ] || [ "$last_stop" -gt "$last_rec" ]; }; then
      reason="stream stopped (Stopped reading data from server after last Listen recovered)"
    fi
  fi
fi

if [ -z "$reason" ]; then
  log "ok: $UNIT connected, stream healthy"
  exit 0
fi

if [ "$started" -gt 0 ] && [ $((now - started)) -lt "$MIN_UPTIME" ]; then
  log "unhealthy ($reason) but $UNIT started $((now - started))s ago (< ${MIN_UPTIME}s); waiting"
  exit 0
fi

last=0
[ -f "$STATE" ] && last=$(cat "$STATE" 2>/dev/null || echo 0)
case "$last" in ''|*[!0-9]*) last=0;; esac
if [ $((now - last)) -lt "$MIN_BETWEEN" ]; then
  log "unhealthy ($reason) but last watchdog restart was $((now - last))s ago (< ${MIN_BETWEEN}s); waiting"
  exit 0
fi

echo "$now" > "$STATE"
if systemctl restart "$UNIT"; then
  log "restarted $UNIT: $reason"
else
  log "restart of $UNIT FAILED: $reason"
fi
exit 0
