#!/usr/bin/env python3
"""PhonePi bot-API failover front (usually the box).

Bots keep calling http://127.0.0.1:11043. This process owns that port and
forwards each request to ONE backend from the ordered cluster list
(HP > Dell > box). Local backend is this machine's PhonePi HTTP port.
Remote backends are reached with SSH direct-tcpip over Tailscale SOCKS5.

Routing follows the phone, then the pin, then the last sticky server:
  1. pinned server if it is up
  2. highest-priority server whose phone WebSocket is connected
  3. sticky last-phone server if it is still up
  4. highest-priority server that is up
A connect failure (nothing sent yet) retries once on the next up backend.
A request that already reached a backend is never replayed.

Logs carry method, path, status and backend only. Never headers or bodies.
State (no secrets): ~/.phonepi/failover-state.json.
Pin: ~/.phonepi/failover-pin containing hp|dell|box.
GET /api/failover, GET /api/cluster, and GET /api/health need a header token
and a single loopback Host. After that check, Host is rewritten to
127.0.0.1:<backend httpPort> so the box (11045) is not 403'd. Snapshots omit
connect/disconnect times. SSH uses RejectPolicy and a pre-seeded known_hosts file.
"""
import hashlib, hmac, http.client, http.server, json, os, socketserver, sys, threading, time

HOME = os.path.expanduser("~")
PP = os.path.join(HOME, ".phonepi")
LISTEN = ("127.0.0.1", int(os.environ.get("PHONEPI_FRONT_PORT", "11043")))
SELF_ID = os.environ.get("PHONEPI_SERVER_ID", "").strip().lower()
KEY = os.environ.get("PHONEPI_HP_KEY", os.path.join(PP, "ssh", "grok-assistant"))
KNOWN = os.path.join(PP, "ssh", "known_hosts")
ALLOWED_HOSTS = {"127.0.0.1", "localhost", "[::1]", "::1"}
SOCKS = ("127.0.0.1", 1055)
STATE = os.path.join(PP, "failover-state.json")
PIN = os.path.join(PP, "failover-pin")
CLUSTER_FILE = os.environ.get(
    "PHONEPI_CLUSTER_CONFIG", os.path.join(PP, "cluster.json")
)
POLL = float(os.environ.get("PHONEPI_FAILOVER_POLL", "5"))
TIMEOUT = 60
HOP = {
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "host",
}

DEFAULT_SERVERS = [
    {
        "id": "hp",
        "name": "HP",
        "tailscaleName": "hp1.tailcbcc46.ts.net",
        "tailscaleIp": "100.108.138.113",
        "httpPort": 11043,
        "sshUser": os.environ.get("PHONEPI_HP_USER", "belhun"),
        "sshHost": os.environ.get("PHONEPI_HP_HOST", "100.108.138.113"),
        "sshKey": os.environ.get("PHONEPI_HP_KEY", KEY),
    },
    {
        "id": "dell",
        "name": "Dell",
        "tailscaleName": "dell-mini-pc.tailcbcc46.ts.net",
        "tailscaleIp": "100.79.4.36",
        "httpPort": 11043,
        "sshUser": os.environ.get("PHONEPI_DELL_USER", os.environ.get("PHONEPI_HP_USER", "belhun")),
        "sshHost": os.environ.get("PHONEPI_DELL_HOST", "100.79.4.36"),
        "sshKey": os.environ.get("PHONEPI_DELL_KEY", KEY),
    },
    {
        "id": "box",
        "name": "Box",
        "tailscaleName": "grokbot-box.tailcbcc46.ts.net",
        "tailscaleIp": None,
        "httpPort": int(os.environ.get("PHONEPI_BOX_HTTP_PORT", "11045")),
        "sshUser": None,
        "sshHost": None,
        "sshKey": None,
    },
]


def log(msg):
    print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), msg, flush=True)


def load_servers():
    try:
        raw = json.load(open(CLUSTER_FILE))
        rows = raw.get("servers") if isinstance(raw, dict) else None
        if not rows:
            return list(DEFAULT_SERVERS)
        out = []
        for i, row in enumerate(rows):
            base = DEFAULT_SERVERS[i] if i < len(DEFAULT_SERVERS) else {}
            sid = str(row.get("id") or base.get("id") or "").strip().lower()
            if not sid:
                continue
            merged = dict(base)
            merged.update(row)
            merged["id"] = sid
            merged["httpPort"] = int(merged.get("httpPort") or 11043)
            if sid == "hp":
                merged["sshUser"] = os.environ.get("PHONEPI_HP_USER", merged.get("sshUser") or "belhun")
                merged["sshHost"] = os.environ.get("PHONEPI_HP_HOST", merged.get("sshHost") or merged.get("tailscaleIp"))
                merged["sshKey"] = os.environ.get("PHONEPI_HP_KEY", merged.get("sshKey") or KEY)
            elif sid == "dell":
                merged["sshUser"] = os.environ.get("PHONEPI_DELL_USER", merged.get("sshUser") or os.environ.get("PHONEPI_HP_USER", "belhun"))
                merged["sshHost"] = os.environ.get("PHONEPI_DELL_HOST", merged.get("sshHost") or merged.get("tailscaleIp"))
                merged["sshKey"] = os.environ.get("PHONEPI_DELL_KEY", merged.get("sshKey") or KEY)
            out.append(merged)
        return out or list(DEFAULT_SERVERS)
    except Exception:
        return list(DEFAULT_SERVERS)


SERVERS = load_servers()
ORDER = [s["id"] for s in SERVERS]
BY_ID = {s["id"]: s for s in SERVERS}


class SshLink:
    def __init__(self, spec):
        self.spec = spec
        self.lock = threading.Lock()
        self.client = None
        self.next_try = 0.0

    def _connect(self):
        import paramiko, socks
        key_path = self.spec.get("sshKey") or KEY
        key = paramiko.Ed25519Key.from_private_key_file(key_path)
        host = self.spec["sshHost"]
        s = socks.socksocket()
        s.set_proxy(socks.SOCKS5, *SOCKS)
        s.settimeout(15)
        s.connect((host, 22))
        if not os.path.isfile(KNOWN):
            raise RuntimeError("known_hosts missing")
        c = paramiko.SSHClient()
        c.load_host_keys(KNOWN)
        c.set_missing_host_key_policy(paramiko.RejectPolicy())
        if not c.get_host_keys().lookup(host):
            raise RuntimeError("host not in known_hosts")
        c.connect(
            host,
            username=self.spec["sshUser"],
            pkey=key,
            sock=s,
            allow_agent=False,
            look_for_keys=False,
            timeout=15,
            banner_timeout=15,
            auth_timeout=15,
        )
        c.get_transport().set_keepalive(20)
        return c

    def channel(self):
        with self.lock:
            t = self.client.get_transport() if self.client else None
            if not (t and t.is_active()):
                if time.time() < self.next_try:
                    raise ConnectionError("%s link backing off" % self.spec["id"])
                try:
                    if self.client:
                        self.client.close()
                    self.client = self._connect()
                    log("%s ssh link up" % self.spec["id"])
                except Exception as e:
                    self.client = None
                    self.next_try = time.time() + 10
                    raise ConnectionError("%s link: %s" % (self.spec["id"], type(e).__name__))
                t = self.client.get_transport()
        ch = t.open_channel(
            "direct-tcpip",
            ("127.0.0.1", int(self.spec["httpPort"])),
            ("127.0.0.1", 0),
            timeout=10,
        )
        ch.settimeout(TIMEOUT)
        return ch


LINKS = {
    s["id"]: SshLink(s)
    for s in SERVERS
    if s["id"] != SELF_ID and s.get("sshHost") and s.get("sshUser")
}


def open_conn(backend):
    spec = BY_ID[backend]
    if backend == SELF_ID:
        c = http.client.HTTPConnection("127.0.0.1", int(spec["httpPort"]), timeout=TIMEOUT)
        c.connect()
        return c
    link = LINKS.get(backend)
    if not link:
        raise ConnectionError("no ssh link for %s" % backend)
    c = http.client.HTTPConnection("127.0.0.1", int(spec["httpPort"]), timeout=TIMEOUT)
    c.sock = link.channel()
    return c


def get_health(backend):
    try:
        c = open_conn(backend)
        c.request("GET", "/api/health", headers={"Host": backend_host_header(backend)})
        r = c.getresponse()
        body = r.read()
        c.close()
        h = json.loads(body)
        return {
            "up": bool(h.get("ok")),
            "phoneConnected": bool(h.get("phoneConnected")),
        }
    except Exception as e:
        return {"up": False, "phoneConnected": False, "error": type(e).__name__}


def pick_active(healths, order, pin, sticky):
    """Must match server/src/cluster-status.ts pickActive."""
    by_id = {row["id"]: row for row in healths}

    def lookup(sid):
        return by_id.get(sid) or {"id": sid, "up": False, "phoneConnected": False}

    next_sticky = sticky
    for sid in order:
        row = lookup(sid)
        if row["up"] and row["phoneConnected"]:
            next_sticky = sid
            break
    if pin in order and lookup(pin)["up"]:
        return pin, "pinned to %s" % pin, next_sticky
    for sid in order:
        row = lookup(sid)
        if row["up"] and row["phoneConnected"]:
            return sid, "phone is on %s" % sid, next_sticky
    if next_sticky and lookup(next_sticky)["up"]:
        return next_sticky, "phone offline; last on %s" % next_sticky, next_sticky
    for sid in order:
        if lookup(sid)["up"]:
            role = "primary" if sid == order[0] else "next available"
            return sid, "phone offline; %s is %s" % (sid, role), next_sticky
    return order[0] if order else SELF_ID, "all servers down", next_sticky


class Router:
    def __init__(self):
        self.lock = threading.Lock()
        self.state = {"active": SELF_ID, "reason": "starting", "sticky": None}
        try:
            self.state["sticky"] = json.load(open(STATE)).get("sticky")
        except Exception:
            pass

    def refresh(self):
        healths = [{"id": sid, **get_health(sid)} for sid in ORDER]
        pin = None
        try:
            pin = open(PIN).read().strip().lower() or None
        except Exception:
            pass
        if pin not in ORDER:
            pin = "auto"
        active, reason, sticky = pick_active(healths, ORDER, pin, self.state.get("sticky"))
        snapshot = {
            "active": active,
            "reason": reason,
            "sticky": sticky,
            "pin": pin,
            "checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "selfId": SELF_ID,
        }
        for row in healths:
            snapshot[row["id"]] = row
        with self.lock:
            changed = active != self.state.get("active")
            self.state = snapshot
        if changed:
            log("route -> %s (%s)" % (active, reason))
        tmp = STATE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.state, f, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, STATE)

    def active(self):
        with self.lock:
            return self.state["active"], dict(self.state)


ROUTER = Router()

SYNC_EVERY = float(os.environ.get("PHONEPI_HISTORY_SYNC_SEC", "1800"))
HIST_DIRS = ("notifications", "location")


def _home_for(spec):
    user = spec.get("sshUser")
    if spec["id"] == SELF_ID:
        return PP
    return "/home/%s/.phonepi" % user


def _read_side(sid, sftp):
    spec = BY_ID[sid]
    out = {}
    for d in HIST_DIRS:
        if sid == SELF_ID:
            base = os.path.join(PP, d)
            names = [n for n in (os.listdir(base) if os.path.isdir(base) else []) if n.endswith(".jsonl")]
            for n in names:
                with open(os.path.join(base, n), "rb") as f:
                    out[(d, n)] = f.read()
        else:
            base = "%s/%s" % (_home_for(spec), d)
            try:
                names = [n for n in sftp.listdir(base) if n.endswith(".jsonl")]
            except IOError:
                names = []
            for n in names:
                with sftp.open("%s/%s" % (base, n), "rb") as f:
                    out[(d, n)] = f.read()
    return out


def _ver(obj):
    for k in ("updatedAt", "updatedAtMs", "capturedAt", "startMs"):
        v = obj.get(k)
        if isinstance(v, (int, float)):
            return v
    return 0


def _merge(dst, src):
    have = {}
    for ln in dst.splitlines():
        try:
            o = json.loads(ln)
            have[o.get("id")] = max(have.get(o.get("id"), 0), _ver(o))
        except Exception:
            pass
    extra = []
    for ln in src.splitlines():
        try:
            o = json.loads(ln)
        except Exception:
            continue
        i = o.get("id")
        if i is None:
            continue
        if i not in have or _ver(o) > have[i]:
            have[i] = _ver(o)
            extra.append(ln)
    if not extra:
        return None
    base = dst if (not dst or dst.endswith(b"\n")) else dst + b"\n"
    return base + b"\n".join(extra) + b"\n"


def _sftp_for(sid):
    link = LINKS.get(sid)
    if not link:
        return None
    if not (link.client and link.client.get_transport() and link.client.get_transport().is_active()):
        link.channel().close()
    return link.client.open_sftp()


def sync_history(active, standby):
    sftp_id = active if active != SELF_ID else standby
    sftp = _sftp_for(sftp_id)
    if sftp is None and (active != SELF_ID and standby != SELF_ID):
        return 0
    try:
        src = _read_side(active, sftp)
        dst = _read_side(standby, sftp)
        changed = 0
        for key in set(src):
            merged = _merge(dst.get(key, b""), src.get(key, b""))
            if merged is None:
                continue
            changed += 1
            d, n = key
            if standby == SELF_ID:
                base = os.path.join(PP, d)
                os.makedirs(base, mode=0o700, exist_ok=True)
                tmp = os.path.join(base, "." + n + ".sync")
                with open(tmp, "wb") as f:
                    f.write(merged)
                os.chmod(tmp, 0o600)
                os.replace(tmp, os.path.join(base, n))
            else:
                spec = BY_ID[standby]
                base = "%s/%s" % (_home_for(spec), d)
                try:
                    sftp.stat(base)
                except IOError:
                    sftp.mkdir(base, 0o700)
                tmp = "%s/.%s.sync" % (base, n)
                with sftp.open(tmp, "wb") as f:
                    f.write(merged)
                sftp.chmod(tmp, 0o600)
                sftp.posix_rename(tmp, "%s/%s" % (base, n))
    finally:
        if sftp:
            sftp.close()
    if not changed:
        return 0
    if get_health(standby).get("phoneConnected"):
        log("history sync: %s got the phone meanwhile; files merged, restart skipped" % standby)
        return changed
    if standby == SELF_ID:
        try:
            os.kill(int(open(os.path.join(PP, "server.pid")).read().strip()), 15)
        except Exception as e:
            log("history sync: local restart failed %s" % type(e).__name__)
    else:
        link = LINKS.get(standby)
        if link and link.client:
            _, o, _ = link.client.exec_command("sudo -n systemctl restart phonepi-server", timeout=30)
            o.channel.recv_exit_status()
    log("history sync %s -> %s: %d file(s) merged, standby restarted" % (active, standby, changed))
    return changed


def sync_loop():
    time.sleep(60)
    while True:
        try:
            _, st = ROUTER.active()
            active = st.get("active")
            for sid in ORDER:
                if sid == active:
                    continue
                row = st.get(sid) or {}
                if row.get("up") and not row.get("phoneConnected") and (st.get(active) or {}).get("phoneConnected"):
                    sync_history(active, sid)
        except Exception as e:
            log("history sync error %s" % type(e).__name__)
        time.sleep(SYNC_EVERY)


def poll_loop():
    while True:
        try:
            ROUTER.refresh()
        except Exception as e:
            log("poll error %s" % type(e).__name__)
        time.sleep(POLL)


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, obj, backend="front"):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-PhonePi-Server", backend)
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def _proxy(self):
        self.close_connection = True
        if not host_ok(self):
            return self._send(403, {"error": "Forbidden host"})
        path = self.path
        routed = path.split("?")[0]
        if routed in ("/api/failover", "/api/cluster", "/api/health"):
            if not token_ok(provided_token(self)):
                return self._send(401, {"error": "Missing or invalid token"})
            if routed in ("/api/failover", "/api/cluster"):
                return self._send(200, public_snapshot(ROUTER.active()[1]))
        n = int(self.headers.get("Content-Length") or 0)
        if n > 2 * 1024 * 1024:
            return self._send(413, {"error": "body too large"})
        body = self.rfile.read(n) if n else None
        first, st = ROUTER.active()
        rest = [sid for sid in ORDER if sid != first and (st.get(sid) or {}).get("up")]
        order = [first] + rest
        last_err = None
        for backend in order:
            headers = {
                k: v
                for k, v in self.headers.items()
                if k.lower() not in HOP
            }
            headers["Host"] = backend_host_header(backend)
            try:
                conn = open_conn(backend)
            except Exception as e:
                last_err = "%s connect: %s" % (backend, type(e).__name__)
                continue
            try:
                conn.request(self.command, path, body=body, headers=headers)
                r = conn.getresponse()
                data = r.read()
            except Exception as e:
                conn.close()
                log("%s %s -> %s error after send %s" % (self.command, path.split("?")[0], backend, type(e).__name__))
                return self._send(502, {"error": "PhonePi backend %s failed mid-request" % backend}, backend)
            conn.close()
            if routed == "/api/health" and r.status == 200:
                try:
                    h = json.loads(data)
                    h.pop("lastConnectedAt", None)
                    h.pop("lastDisconnectedAt", None)
                    data = json.dumps(h).encode()
                except Exception:
                    pass
            self.send_response(r.status)
            for k, v in r.getheaders():
                if k.lower() not in HOP and k.lower() != "content-length":
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("X-PhonePi-Server", backend)
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
            if path.split("?")[0] != "/api/health":
                log("%s %s -> %s %d" % (self.command, path.split("?")[0], backend, r.status))
            return
        log("%s %s -> no backend (%s)" % (self.command, path.split("?")[0], last_err))
        return self._send(503, {"error": "No PhonePi server reachable"})

    do_GET = do_POST = do_PUT = do_DELETE = _proxy


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128


def host_values(headers):
    if hasattr(headers, "get_all"):
        return [h.strip() for h in (headers.get_all("Host") or []) if h and h.strip()]
    raw = headers.get("Host")
    return [raw.strip()] if raw and raw.strip() else []


def backend_host_header(backend):
    spec = BY_ID.get(backend) or {}
    port = int(spec.get("httpPort") or 11043)
    return "127.0.0.1:%d" % port


def host_ok(handler):
    hosts = host_values(handler.headers)
    if len(hosts) != 1:
        return False
    raw = hosts[0].lower()
    host = raw.rsplit("]", 1)[0] + "]" if raw.startswith("[") else raw.split(":", 1)[0]
    if host not in ALLOWED_HOSTS:
        return False
    if handler.headers.get("Origin"):
        return False
    return True


def provided_token(handler):
    auth = handler.headers.get("Authorization") or ""
    if auth.lower().startswith("bearer "):
        parts = auth.split(None, 1)
        return parts[1].strip() if len(parts) > 1 else ""
    return (
        handler.headers.get("X-PhonePi-Read-Token")
        or handler.headers.get("X-PhonePi-Token")
        or ""
    ).strip()


def expected_tokens():
    out = []
    for key in (
        "PHONEPI_CLUSTER_ADMIN_TOKEN",
        "PHONEPI_WS_TOKEN",
        "PHONEPI_READ_TOKEN",
    ):
        value = os.environ.get(key, "").strip()
        if value:
            out.append(value)
    return out


def token_ok(provided, expecteds=None):
    if not provided:
        return False
    right = hashlib.sha256(provided.encode("utf-8")).digest()
    for expected in expecteds if expecteds is not None else expected_tokens():
        if hmac.compare_digest(hashlib.sha256(expected.encode("utf-8")).digest(), right):
            return True
    return False


def public_snapshot(state):
    out = {}
    for key, value in state.items():
        if key in ("lastConnectedAt", "lastDisconnectedAt"):
            continue
        if isinstance(value, dict):
            row = dict(value)
            row.pop("lastConnectedAt", None)
            row.pop("lastDisconnectedAt", None)
            out[key] = row
        else:
            out[key] = value
    return out


def main():
    if not SELF_ID or SELF_ID not in BY_ID:
        log("PHONEPI_SERVER_ID is required (hp|dell|box)")
        sys.exit(2)
    srv = Server(LISTEN, Handler)
    ROUTER.refresh()
    threading.Thread(target=poll_loop, daemon=True).start()
    if SYNC_EVERY > 0:
        threading.Thread(target=sync_loop, daemon=True).start()
    log(
        "failover front on %s:%d self=%s order=%s; route=%s"
        % (LISTEN[0], LISTEN[1], SELF_ID, ",".join(ORDER), ROUTER.active()[0])
    )
    srv.serve_forever()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--self-test":
        healths = [
            {"id": "hp", "up": False, "phoneConnected": False},
            {"id": "dell", "up": True, "phoneConnected": True},
            {"id": "box", "up": True, "phoneConnected": False},
        ]
        active, reason, _ = pick_active(healths, ["hp", "dell", "box"], "auto", None)
        assert active == "dell", (active, reason)
        active, reason, _ = pick_active(healths, ["hp", "dell", "box"], "box", None)
        assert active == "box", (active, reason)
        assert token_ok("abc", ["abc"])
        assert not token_ok("abc", ["abd"])
        assert not token_ok("", ["abc"])
        snap = public_snapshot(
            {"hp": {"up": True, "lastConnectedAt": "secret", "phoneConnected": True}}
        )
        assert "lastConnectedAt" not in snap["hp"]
        assert backend_host_header("box") == "127.0.0.1:%s" % DEFAULT_SERVERS[2]["httpPort"]
        assert backend_host_header("hp") == "127.0.0.1:11043"

        class H:
            def __init__(self, hosts, origin=None):
                self._hosts = hosts
                self._origin = origin

            def get_all(self, name):
                if name.lower() == "host":
                    return list(self._hosts)
                return []

            def get(self, name, default=None):
                if name.lower() == "origin":
                    return self._origin
                if name.lower() == "host":
                    return self._hosts[-1] if self._hosts else default
                return default

        class Req:
            def __init__(self, hosts, origin=None):
                self.headers = H(hosts, origin)

        assert host_ok(Req(["127.0.0.1:11043"]))
        assert not host_ok(Req(["127.0.0.1:11043", "evil.example"]))
        assert not host_ok(Req([]))
        print("ok")
        sys.exit(0)
    main()
