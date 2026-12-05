#!/usr/bin/env bash
# Hands-off PhonePi recovery after a box refresh. Idempotent; safe to run any number of times.
# Never prints the PhonePi token or TS_AUTHKEY.
#  1) Tailscale binaries: /usr/local/bin <- ~/.phonepi/bin (persisted); download only as fallback.
#  2) tailscaled as the box user (userspace, SOCKS5 127.0.0.1:1055), state in ~/.phonepi/tailscale
#     (survives refresh; box-owned so the home sync can copy it).
#  3) If logged out and TS_AUTHKEY is set: tailscale up --hostname=grokbot-box with the key.
#  4) tailscale serve --https=443 -> 127.0.0.1:11041.
#  5) Rebuild server/dist if missing; start the watchdog if the box server's own
#     bot API (127.0.0.1:11045) is not ok; start the failover front on 127.0.0.1:11043
#     (HP > Dell > box). Refuse to start if ~/.phonepi/env or PHONEPI_WS_TOKEN is missing.
#     Health uses PHONEPI_HTTP_PORT (box 11045, HP default 11043).
#  6) Start the Google Messages bridge (127.0.0.1:11042) if it's down AND this
#     machine is the texting owner. Do not set OPENMESSAGES_READONLY: the send
#     gateway (11044) forwards send_message through that same bridge. Write
#     ~/.phonepi/gmessages.pid so cluster stop can signal it.
set -uo pipefail
umask 077
TS_VERSION="${TS_VERSION:-1.104.1}"
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PP="$HOME/.phonepi"
PBIN="$PP/bin"
TSDIR="$PP/tailscale"
SOCK="$TSDIR/tailscaled.sock"
GM_DIR=/workspace/phonepi-linux
LOCK=/tmp/phonepi-restore.lock
# Take the auth key out of the environment so child daemons never inherit it.
TSK="${TS_AUTHKEY:-}"; unset TS_AUTHKEY
log() { echo "[restore $(date +%H:%M:%S)] $*"; }
ts() { /usr/local/bin/tailscale --socket="$SOCK" "$@"; }
front_failover() {
  python3 -c '
import json, os, sys, urllib.request
env_path, mode = sys.argv[1], sys.argv[2]
token = ""
if os.path.isfile(env_path):
    for line in open(env_path):
        line = line.strip()
        if line.startswith("export "):
            line = line[7:]
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip().strip("\"").strip("'"'"'")
        if k in ("PHONEPI_CLUSTER_ADMIN_TOKEN", "PHONEPI_READ_TOKEN", "PHONEPI_WS_TOKEN") and v and not token:
            token = v
req = urllib.request.Request("http://127.0.0.1:11043/api/failover")
req.add_header("Host", "127.0.0.1:11043")
if token:
    req.add_header("Authorization", "Bearer " + token)
try:
    body = urllib.request.urlopen(req, timeout=3).read()
except Exception:
    sys.exit(1)
if mode == "check":
    sys.exit(0)
s = json.loads(body)
print("active=%s (%s)" % (s.get("active"), s.get("reason")))
' "$PP/env" "$1"
}
owns_texting() {
  python3 -c '
import json, os, sys, urllib.request
pp, port = sys.argv[1], sys.argv[2]
sid = os.environ.get("PHONEPI_SERVER_ID", "").strip().lower()
env_path = os.path.join(pp, "env")
token = ""
if os.path.isfile(env_path):
    for line in open(env_path):
        line = line.strip()
        if line.startswith("export "):
            line = line[7:]
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip().strip("\"").strip("'"'"'")
        if k == "PHONEPI_SERVER_ID" and v and not sid:
            sid = v.lower()
        if k in ("PHONEPI_CLUSTER_ADMIN_TOKEN", "PHONEPI_CLUSTER_STATUS_TOKEN", "PHONEPI_READ_TOKEN", "PHONEPI_WS_TOKEN") and v and not token:
            token = v
if not sid:
    sys.exit(1)
owner = ""
try:
    req = urllib.request.Request("http://127.0.0.1:%s/api/cluster" % port)
    req.add_header("Host", "127.0.0.1:%s" % port)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    body = json.loads(urllib.request.urlopen(req, timeout=3).read())
    best_epoch = -1
    for row in body.get("servers") or []:
        epoch = row.get("textingEpoch")
        name = str(row.get("textingOwner") or "").lower()
        if not name:
            continue
        n = int(epoch) if isinstance(epoch, int) or (isinstance(epoch, str) and str(epoch).isdigit()) else 0
        if n > best_epoch:
            best_epoch = n
            owner = name
    if not owner:
        owner = str(body.get("textingOwner") or "").lower()
except Exception:
    owner = ""
if not owner:
    try:
        raw = open(os.path.join(pp, "texting-owner")).read().strip()
    except Exception:
        sys.exit(1)
    if raw.startswith("{"):
        try:
            rec = json.loads(raw)
            owner = str(rec.get("owner") or "").lower()
        except Exception:
            sys.exit(1)
    else:
        owner = raw.lower()
sys.exit(0 if owner == sid else 1)
' "$PP" "$http_port"
}
write_bridge_pid() {
  python3 -c '
import glob, os, sys
port = 11042
hexport = "%04X" % port
inode = None
for path in ("/proc/net/tcp", "/proc/net/tcp6"):
    try:
        lines = open(path)
    except OSError:
        continue
    next(lines, None)
    for line in lines:
        parts = line.split()
        if len(parts) < 10 or parts[3] != "0A":
            continue
        if parts[1].split(":")[-1].upper() == hexport:
            inode = parts[9]
            break
    if inode:
        break
if not inode or inode == "0":
    sys.exit(1)
needle = "socket:[%s]" % inode
for fd in glob.glob("/proc/[0-9]*/fd/[0-9]*"):
    try:
        if os.readlink(fd) != needle:
            continue
        pid = fd.split("/")[2]
        path = os.path.join(os.path.expanduser("~/.phonepi"), "gmessages.pid")
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            f.write(pid + "\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
        sys.exit(0)
    except OSError:
        continue
sys.exit(1)
'
}
bridge_start_cmd() {
  local cmd=""
  if [[ -f "$PP/env" && -r "$PP/env" ]]; then
    cmd=$(sed -n 's/^\(export \)\{0,1\}PHONEPI_BRIDGE_START=//p' "$PP/env" | tail -1 | tr -d '"' | tr -d "'")
  fi
  printf "%s" "$cmd"
}

exec 9>"$LOCK"
flock -n 9 || { log "another restore is running; exiting"; exit 0; }
mkdir -p "$PBIN" "$TSDIR"

# 0) Re-install the ~/.bashrc autostart hook if a refresh dropped it.
if ! grep -q ">>> phonepi autorestore >>>" "$HOME/.bashrc" 2>/dev/null && [[ -f "$REPO/scripts/bashrc-autorestore.snippet" ]]; then
  { cat "$REPO/scripts/bashrc-autorestore.snippet"; cat "$HOME/.bashrc" 2>/dev/null; } > "$HOME/.bashrc.new" && mv "$HOME/.bashrc.new" "$HOME/.bashrc" && chmod 644 "$HOME/.bashrc"
  log "re-installed ~/.bashrc autorestore hook"
fi

# 1) binaries
if ! /usr/local/bin/tailscaled --version 2>/dev/null | head -1 | grep -qx "$TS_VERSION"; then
  if [[ ! -x "$PBIN/tailscaled" ]] || ! "$PBIN/tailscale" version 2>/dev/null | head -1 | grep -qx "$TS_VERSION"; then
    log "downloading tailscale $TS_VERSION (no persisted copy)"
    tmp=$(mktemp -d)
    curl -fsSL -o "$tmp/ts.tgz" "https://pkgs.tailscale.com/stable/tailscale_${TS_VERSION}_amd64.tgz" \
      && tar xzf "$tmp/ts.tgz" -C "$tmp" \
      && install -m 0755 "$tmp/tailscale_${TS_VERSION}_amd64/tailscale" "$tmp/tailscale_${TS_VERSION}_amd64/tailscaled" "$PBIN/"
    rm -rf "$tmp"
  fi
  log "installing tailscale into /usr/local/bin from $PBIN"
  sudo install -m 0755 "$PBIN/tailscale" "$PBIN/tailscaled" /usr/local/bin/
fi

# 2) tailscaled (box user, persisted state)
if ! pgrep -u "$(id -u)" -x tailscaled >/dev/null; then
  log "starting tailscaled (state $TSDIR)"
  nohup /usr/local/bin/tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055 \
    --statedir="$TSDIR" --socket="$SOCK" >>"$TSDIR/tailscaled.log" 2>&1 9>&- &
  for _ in $(seq 1 20); do [[ -S "$SOCK" ]] && break; sleep 0.5; done
  sleep 2
fi
# Make plain `sudo tailscale ...` find this daemon too.
sudo mkdir -p /var/run/tailscale && sudo ln -sfn "$SOCK" /var/run/tailscale/tailscaled.sock

# 3) login if needed
state=$(ts status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null)
if [[ "$state" != "Running" ]]; then
  if [[ -n "$TSK" ]]; then
    log "tailscale state '$state'; logging in with TS_AUTHKEY"
    # Key goes through an fd, never argv (ps) or the child env.
    ts up --hostname=grokbot-box --auth-key=file:/dev/fd/8 --timeout=60s 8< <(printf %s "$TSK") >/dev/null 2>&1 \
      || log "tailscale up failed (key expired/revoked? check $TSDIR/tailscaled.log)"
    state=$(ts status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null)
  else
    log "tailscale state '$state' and TS_AUTHKEY not set; manual: tailscale --socket=$SOCK up --hostname=grokbot-box"
  fi
fi

# 4) serve
if [[ "$state" == "Running" ]]; then
  if ! ts serve status 2>/dev/null | grep -q "127.0.0.1:11041"; then
    ts serve --bg --https=443 http://127.0.0.1:11041 >/dev/null 2>&1 && log "serve configured" || log "serve failed"
  fi
  log "tailscale: $(ts status --json 2>/dev/null | python3 -c 'import sys,json; s=json.load(sys.stdin)["Self"]; print(s["HostName"], s["DNSName"].rstrip("."), "online" if s.get("Online") else "offline")' 2>/dev/null)"
fi

# 5) PhonePi server
http_port=11043
if [[ -f "$PP/env" && -r "$PP/env" ]]; then
  extracted=$(sed -n 's/^\(export \)\{0,1\}PHONEPI_HTTP_PORT=\([0-9]\{1,5\}\).*/\2/p' "$PP/env" | tail -1)
  if [[ "${extracted}" =~ ^[0-9]+$ ]]; then
    http_port="$extracted"
  fi
fi
health_url="http://127.0.0.1:${http_port}/api/health"
if [[ ! -f "$PP/cluster.json" && -f "$REPO/config/cluster.json" ]]; then
  install -m 600 "$REPO/config/cluster.json" "$PP/cluster.json"
fi

if [[ ! -f "$REPO/server/dist/index.js" ]]; then
  log "building server/dist"
  (exec 9>&-; cd "$REPO/server" && npm ci --silent && npm run build --silent) >/tmp/phonepi-build.log 2>&1 || log "build failed (see /tmp/phonepi-build.log)"
fi
export PHONEPI_ENV_FILE="${PHONEPI_ENV_FILE:-$PP/env}"
if ! "$REPO/scripts/phonepi-env-check.sh"; then
  log "ALERT: PhonePi env/token missing; not starting the server open. Fix $PP/env and rerun restore."
elif ! curl -fsS -m 3 "$health_url" 2>/dev/null | grep -q '"ok":true'; then
  if ! "$REPO/scripts/phonepi-watchdog.sh" status 2>/dev/null | grep -q "watchdog running"; then
    rm -f "$PP/watchdog.pid" "$PP/server.pid"
    "$REPO/scripts/phonepi-watchdog.sh" start >/dev/null 9>&-
  fi
  for _ in $(seq 1 20); do curl -fsS -m 2 "$health_url" 2>/dev/null | grep -q '"ok":true' && break; sleep 1; done
fi
log "box server: $(curl -fsS -m 3 "$health_url" 2>/dev/null | python3 -c 'import sys,json; h=json.load(sys.stdin); print("ok" if h.get("ok") else "NOT ok", "phoneConnected=%s" % h.get("phoneConnected"))' 2>/dev/null || echo DOWN)"
if ! "$REPO/scripts/phonepi-failover.sh" status 2>/dev/null | grep -q "failover running"; then
  rm -f "$PP/failover-watchdog.pid" "$PP/failover.pid"
  "$REPO/scripts/phonepi-failover.sh" start >/dev/null 2>&1 9>&- || log "failover front did not start"
  for _ in $(seq 1 20); do
    front_failover check && break
    sleep 1
  done
fi
log "failover: $(front_failover status 2>/dev/null || echo DOWN)"

# 6) Google Messages bridge (loopback). Same launch as get-texts.sh -status.
# The PhonePi Node watchdog above is the phone server; it is not gated on
# texting ownership. Bridge start, PHONEPI_BRIDGE_START, and the send gateway are.
if owns_texting; then
  if [[ -x "$GM_DIR/get-texts.sh" ]] && ! (exec 3<>/dev/tcp/127.0.0.1/11042) 2>/dev/null; then
    log "starting gmessages bridge (send-capable; send gateway uses 11042)"
    (cd "$GM_DIR" && env -u OPENMESSAGES_READONLY timeout 60 ./get-texts.sh -status </dev/null >/dev/null 2>&1 9>&-) || log "gmessages bridge did not start (re-pair needed?)"
  fi
  start_cmd=$(bridge_start_cmd)
  if [[ -n "$start_cmd" ]] && ! (exec 3<>/dev/tcp/127.0.0.1/11042) 2>/dev/null; then
    log "starting PHONEPI_BRIDGE_START"
    ( $start_cmd </dev/null >/dev/null 2>&1 9>&- ) || log "PHONEPI_BRIDGE_START did not start"
  fi
  write_bridge_pid || log "gmessages pidfile not written"
  if [[ -x /workspace/phonepi/scripts/start-send-gateway.sh ]]; then
    /workspace/phonepi/scripts/start-send-gateway.sh start >/dev/null 2>&1 9>&- || log "send gateway did not start"
  elif [[ -x "$REPO/scripts/start-send-gateway.sh" ]]; then
    "$REPO/scripts/start-send-gateway.sh" start >/dev/null 2>&1 9>&- || log "send gateway did not start"
  fi
else
  log "not texting owner: skipping gmessages bridge, PHONEPI_BRIDGE_START, and send gateway"
fi
(exec 3<>/dev/tcp/127.0.0.1/11042) 2>/dev/null && log "gmessages bridge: listening" || log "gmessages bridge: down"
(exec 3<>/dev/tcp/127.0.0.1/11044) 2>/dev/null && log "send gateway: listening" || log "send gateway: down"
exit 0
