#!/usr/bin/env bash
# Hands-off PhonePi recovery after a Linux host refresh. Idempotent.
# Never prints the PhonePi token or TS_AUTHKEY.
#
# Env:
#   PHONEPI_TS_HOSTNAME          Tailscale hostname (default: phonepi)
#   PHONEPI_GMESSAGES_DIR        directory with get-texts helper (default: this scripts dir)
#   PHONEPI_TEXTING_OWNER_FILE   owner file (default: $HOME/.phonepi/texting-owner)
#   PHONEPI_REMOTE_TEXTING_OWNER if the owner file matches this value, skip local bridge/watcher
#   PHONEPI_WATCHER_DIR          optional message-triggers directory
#   PHONEPI_HTTP_PORT            health port (default 11041 on main; override if needed)
#   TS_VERSION                   Tailscale version to install if missing
set -uo pipefail
umask 077
TS_VERSION="${TS_VERSION:-1.104.1}"
TS_HOSTNAME="${PHONEPI_TS_HOSTNAME:-phonepi}"
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PP="$HOME/.phonepi"
PBIN="$PP/bin"
TSDIR="$PP/tailscale"
SOCK="$TSDIR/tailscaled.sock"
GM_DIR="${PHONEPI_GMESSAGES_DIR:-$REPO/scripts}"
OWNER_FILE="${PHONEPI_TEXTING_OWNER_FILE:-$PP/texting-owner}"
REMOTE_OWNER="${PHONEPI_REMOTE_TEXTING_OWNER:-}"
WATCHER_DIR="${PHONEPI_WATCHER_DIR:-}"
HTTP_PORT="${PHONEPI_HTTP_PORT:-11041}"
BRIDGE_PORT="${OPENMESSAGES_PORT:-11042}"
GATEWAY_PORT="${PHONEPI_SEND_GATEWAY_PORT:-11044}"
LOCK=/tmp/phonepi-restore.lock
TSK="${TS_AUTHKEY:-}"; unset TS_AUTHKEY
log() { echo "[restore $(date +%H:%M:%S)] $*"; }
ts() { /usr/local/bin/tailscale --socket="$SOCK" "$@"; }

remote_owns_texting() {
  [[ -n "$REMOTE_OWNER" ]] || return 1
  [[ -f "$OWNER_FILE" ]] || return 1
  python3 - "$OWNER_FILE" "$REMOTE_OWNER" <<'PY'
import json, sys
path, want = sys.argv[1], sys.argv[2].strip().lower()
try:
    raw = open(path, encoding="utf-8").read().strip()
except OSError:
    sys.exit(1)
owner = raw
if raw.startswith("{"):
    try:
        owner = str(json.loads(raw).get("owner") or "")
    except Exception:
        sys.exit(1)
sys.exit(0 if owner.strip().lower() == want else 1)
PY
}

exec 9>"$LOCK"
flock -n 9 || { log "another restore is running; exiting"; exit 0; }
mkdir -p "$PBIN" "$TSDIR"

if ! grep -q ">>> phonepi autorestore >>>" "$HOME/.bashrc" 2>/dev/null && [[ -f "$REPO/scripts/bashrc-autorestore.snippet" ]]; then
  { cat "$REPO/scripts/bashrc-autorestore.snippet"; cat "$HOME/.bashrc" 2>/dev/null; } > "$HOME/.bashrc.new" && mv "$HOME/.bashrc.new" "$HOME/.bashrc" && chmod 644 "$HOME/.bashrc"
  log "re-installed ~/.bashrc autorestore hook"
fi

if ! /usr/local/bin/tailscaled --version 2>/dev/null | head -1 | grep -qx "$TS_VERSION"; then
  if [[ ! -x "$PBIN/tailscaled" ]] || ! "$PBIN/tailscale" version 2>/dev/null | head -1 | grep -qx "$TS_VERSION"; then
    log "downloading tailscale $TS_VERSION (no persisted copy)"
    tmp=$(mktemp -d)
    curl -fsSL -o "$tmp/ts.tgz" "https://pkgs.tailscale.com/stable/tailscale_${TS_VERSION}_amd64.tgz" \
      && tar xzf "$tmp/ts.tgz" -C "$tmp" \
      && install -m 0755 "$tmp/tailscale_${TS_VERSION}_amd64/tailscale" "$tmp/tailscale_${TS_VERSION}_amd64/tailscaled" "$PBIN/"
    rm -rf "$tmp"
  fi
  if [[ -x "$PBIN/tailscale" && -x "$PBIN/tailscaled" ]]; then
    log "installing tailscale into /usr/local/bin from $PBIN"
    sudo install -m 0755 "$PBIN/tailscale" "$PBIN/tailscaled" /usr/local/bin/
  fi
fi

if command -v tailscaled >/dev/null 2>&1 && ! pgrep -u "$(id -u)" -x tailscaled >/dev/null; then
  log "starting tailscaled (state $TSDIR)"
  nohup /usr/local/bin/tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055 \
    --statedir="$TSDIR" --socket="$SOCK" >>"$TSDIR/tailscaled.log" 2>&1 9>&- &
  for _ in $(seq 1 20); do [[ -S "$SOCK" ]] && break; sleep 0.5; done
  sleep 2
fi
if [[ -S "$SOCK" ]]; then
  sys_sock=/var/run/tailscale/tailscaled.sock
  if [[ -S "$sys_sock" && ! -L "$sys_sock" ]]; then
    log "keeping existing system Tailscale socket at $sys_sock"
  else
    sudo mkdir -p /var/run/tailscale && sudo ln -sfn "$SOCK" "$sys_sock"
  fi
fi

if [[ -S "$SOCK" ]]; then
  state=$(ts status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null)
  if [[ "$state" != "Running" ]]; then
    if [[ -n "$TSK" ]]; then
      log "tailscale state '$state'; logging in with TS_AUTHKEY"
      ts up --hostname="$TS_HOSTNAME" --auth-key=file:/dev/fd/8 --timeout=60s 8< <(printf %s "$TSK") >/dev/null 2>&1 \
        || log "tailscale up failed (key expired/revoked? check $TSDIR/tailscaled.log)"
      state=$(ts status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null)
    else
      log "tailscale state '$state' and TS_AUTHKEY not set; manual: tailscale --socket=$SOCK up --hostname=$TS_HOSTNAME"
    fi
  fi
  if [[ "$state" == "Running" ]]; then
    if ! ts serve status 2>/dev/null | grep -q "127.0.0.1:${HTTP_PORT}"; then
      ts serve --bg --https=443 "http://127.0.0.1:${HTTP_PORT}" >/dev/null 2>&1 && log "serve configured" || log "serve failed"
    fi
    log "tailscale: $(ts status --json 2>/dev/null | python3 -c 'import sys,json; s=json.load(sys.stdin)["Self"]; print(s["HostName"], s["DNSName"].rstrip("."), "online" if s.get("Online") else "offline")' 2>/dev/null)"
  fi
fi

if [[ ! -f "$REPO/server/dist/index.js" ]]; then
  log "building server/dist"
  (exec 9>&-; cd "$REPO/server" && npm ci --silent && npm run build --silent) >/tmp/phonepi-build.log 2>&1 || log "build failed (see /tmp/phonepi-build.log)"
fi
if [[ -f "$REPO/server/dist/cli.js" ]]; then
  if ! curl -fsS -m 3 "http://127.0.0.1:${HTTP_PORT}/api/health" 2>/dev/null | grep -q '"ok":true'; then
    log "starting PhonePi MCP server"
    (cd "$REPO/server" && node dist/cli.js start -b -p "$HTTP_PORT") >/dev/null 9>&- || log "PhonePi MCP server did not start"
    for _ in $(seq 1 20); do curl -fsS -m 2 "http://127.0.0.1:${HTTP_PORT}/api/health" 2>/dev/null | grep -q '"ok":true' && break; sleep 1; done
  fi
fi

if remote_owns_texting; then
  log "gmessages bridge: not started (texting owner is $REMOTE_OWNER)"
elif [[ -f "$GM_DIR/get-texts.py" ]] && ! (exec 3<>/dev/tcp/127.0.0.1/${BRIDGE_PORT}) 2>/dev/null; then
  log "starting read-only gmessages bridge"
  (cd "$GM_DIR" && timeout 60 python3 ./get-texts.py -status </dev/null >/dev/null 2>&1 9>&-) || log "gmessages bridge did not start (re-pair needed?)"
fi
(exec 3<>/dev/tcp/127.0.0.1/${BRIDGE_PORT}) 2>/dev/null && log "gmessages bridge: listening" || log "gmessages bridge: down"

if [[ -x "$REPO/scripts/start-send-gateway.sh" ]]; then
  if remote_owns_texting; then
    log "send gateway: local start skipped (texting owner is $REMOTE_OWNER); gateway will forward"
  fi
  "$REPO/scripts/start-send-gateway.sh" start >/dev/null 2>&1 9>&- || log "send gateway did not start"
fi
(exec 3<>/dev/tcp/127.0.0.1/${GATEWAY_PORT}) 2>/dev/null && log "send gateway: listening" || log "send gateway: down"

if [[ -n "$WATCHER_DIR" && -x "$WATCHER_DIR/start-watcher.sh" ]]; then
  if remote_owns_texting; then
    log "message-triggers watcher: not started (texting owner is $REMOTE_OWNER)"
  elif ! pgrep -f "message-triggers/start-watcher.sh run" >/dev/null 2>&1; then
    "$WATCHER_DIR/start-watcher.sh" start >/dev/null 9>&- || log "message-triggers watcher did not start"
  fi
  pgrep -f "message-triggers/start-watcher.sh run" >/dev/null && log "message-triggers watcher: running" || log "message-triggers watcher: down"
fi
exit 0
