#!/usr/bin/env python3
"""Google Messages pairing with automatic browser cookie + BotGuard capture.

Opens stock Firefox for Google account sign-in. Optionally sends that browser
and the BotGuard Chrome helper through an SSH SOCKS5 tunnel so sign-in and
pair-google exit from the same IP as the machine that runs the bridge.

Cookies and the BotGuard token stay in memory, then go to cookies-input.txt
(mode 600) locally or over SSH stdin. Cookie, token, and session values are
never printed or logged. Temporary Firefox profiles and cookie copies are
removed in a finally block.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import selectors
import shlex
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BOTGUARD_JS = os.path.join(HERE, "pair-google-botguard.js")
REQUIRED = ["SID", "HSID", "SSID", "OSID", "APISID", "SAPISID"]
REDACT = re.compile(r"[A-Za-z0-9+/=_\-]{30,}")
SOCKS_PROC = None


def env(name, default=""):
    return os.environ.get(name, default).strip()


def default_data_dir():
    return env("PHONEPI_GMESSAGES_DATA_DIR") or os.path.join(
        os.path.expanduser("~"), ".local", "share", "phonepi-gmessages"
    )


def default_pair_bin():
    if env("PHONEPI_PAIR_BIN"):
        return env("PHONEPI_PAIR_BIN")
    repo_bin = os.path.abspath(os.path.join(HERE, "..", "..", "messages-bridge", "phonepi-gmessages"))
    return repo_bin


class Config:
    def __init__(self, args):
        self.ssh_target = args.ssh_target or env("PHONEPI_SSH_TARGET")
        self.ssh_key = args.ssh_key or env("PHONEPI_SSH_KEY")
        self.ssh_proxy = args.ssh_proxy or env("PHONEPI_SSH_PROXY")
        self.ssh_host_alias = args.ssh_host_alias or env("PHONEPI_SSH_HOST_ALIAS")
        self.local = args.local or not (args.ssh_target or env("PHONEPI_SSH_TARGET"))
        if args.data_dir or env("PHONEPI_GMESSAGES_DATA_DIR"):
            self.data_dir = args.data_dir or default_data_dir()
        elif self.local:
            self.data_dir = default_data_dir()
        else:
            # Remote path; the remote shell expands $HOME.
            self.data_dir = "$HOME/.local/share/phonepi-gmessages"
        if args.pair_bin or env("PHONEPI_PAIR_BIN"):
            self.pair_bin = args.pair_bin or env("PHONEPI_PAIR_BIN")
        elif self.local:
            self.pair_bin = default_pair_bin()
        else:
            self.pair_bin = "phonepi-gmessages"
        self.bridge_unit = args.bridge_unit or env("PHONEPI_BRIDGE_UNIT", "phonepi-gmessages")
        self.status_file = args.status_file or env("PHONEPI_STATUS_FILE", "/tmp/pair-google-auto.status")
        self.socks_port = int(args.socks_port or env("PAIR_SOCKS_PORT", "10805"))
        self.use_socks = args.socks
        self.manage_unit = args.manage_unit
        self.signin_timeout_s = int(env("PAIR_SIGNIN_TIMEOUT_MS", "1200000")) / 1000.0
        self.emoji_timeout_s = int(env("PAIR_EMOJI_TIMEOUT_S", "300"))
        if self.local:
            self.use_socks = False if args.socks is None else bool(args.socks)
        elif args.socks is None:
            self.use_socks = True


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="Pair Google Messages with Google account sign-in + BotGuard attestation."
    )
    p.add_argument("--ssh-target", help="Remote bridge host, e.g. user@messages-host (env PHONEPI_SSH_TARGET)")
    p.add_argument("--ssh-key", help="SSH private key path (env PHONEPI_SSH_KEY)")
    p.add_argument("--ssh-proxy", help="Optional SSH ProxyCommand (env PHONEPI_SSH_PROXY)")
    p.add_argument("--ssh-host-alias", help="Optional HostKeyAlias (env PHONEPI_SSH_HOST_ALIAS)")
    p.add_argument("--data-dir", help="Bridge data dir (env PHONEPI_GMESSAGES_DATA_DIR)")
    p.add_argument("--pair-bin", help="phonepi-gmessages binary (env PHONEPI_PAIR_BIN)")
    p.add_argument("--bridge-unit", help="systemd unit to stop/start around pairing (env PHONEPI_BRIDGE_UNIT)")
    p.add_argument("--status-file", help="Status log path (env PHONEPI_STATUS_FILE)")
    p.add_argument("--socks-port", type=int, help="Local SOCKS port (env PAIR_SOCKS_PORT, default 10805)")
    p.add_argument("--local", action="store_true", help="Pair on this machine; skip SSH")
    p.add_argument("--socks", dest="socks", action="store_true", default=None, help="Force SSH SOCKS5 tunnel")
    p.add_argument("--no-socks", dest="socks", action="store_false", help="Do not start a SOCKS tunnel")
    p.add_argument("--manage-unit", action="store_true", default=None, help="Stop/start the bridge systemd unit")
    p.add_argument("--no-manage-unit", dest="manage_unit", action="store_false", help="Leave the bridge unit alone")
    return p.parse_args(argv)


CFG = None  # set in main


def status(msg):
    line = time.strftime("%Y-%m-%dT%H:%M:%S%z") + " " + msg
    try:
        fd = os.open(CFG.status_file, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        os.write(fd, (line + "\n").encode())
        os.close(fd)
    except Exception:
        pass
    print(msg, flush=True)


def safe(line):
    return REDACT.sub("<redacted>", line.rstrip("\n"))


def ssh_base():
    cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20"]
    if CFG.ssh_key:
        cmd.extend(["-i", os.path.expanduser(CFG.ssh_key)])
    if CFG.ssh_host_alias:
        cmd.extend(["-o", "HostKeyAlias=" + CFG.ssh_host_alias])
    if CFG.ssh_proxy:
        cmd.extend(["-o", "ProxyCommand=" + CFG.ssh_proxy])
    cmd.append(CFG.ssh_target)
    return cmd


def remote(cmd, stdin=None, timeout=60):
    if CFG.local:
        return subprocess.run(["bash", "-lc", cmd], input=stdin, capture_output=True, timeout=timeout)
    return subprocess.run(ssh_base() + [cmd], input=stdin, capture_output=True, timeout=timeout)


def remote_path(path):
    """Quote a remote path, leaving a leading $HOME unquoted so the remote shell expands it."""
    if path.startswith("$HOME/"):
        return '"$HOME/' + path[len("$HOME/"):].replace('"', '\\"') + '"'
    if path == "$HOME":
        return '"$HOME"'
    return shlex.quote(path)


def cleanup_cookies():
    path = remote_path(CFG.data_dir + "/cookies-input.txt")
    try:
        remote("shred -u " + path + " 2>/dev/null || rm -f " + path)
    except Exception:
        pass


def start_socks():
    """Dedicated SSH dynamic SOCKS5 proxy on 127.0.0.1:socks_port."""
    global SOCKS_PROC
    probe = socket.socket()
    try:
        probe.bind(("127.0.0.1", CFG.socks_port))
    except OSError:
        probe.close()
        status("ERROR: 127.0.0.1:%d is already in use" % CFG.socks_port)
        return False
    probe.close()
    cmd = ssh_base()
    # Insert tunnel flags after "ssh"
    tun = ["ssh", "-N", "-D", "127.0.0.1:%d" % CFG.socks_port, "-o", "ExitOnForwardFailure=yes",
           "-o", "ServerAliveInterval=30"] + cmd[1:]
    SOCKS_PROC = subprocess.Popen(tun, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL, start_new_session=True)
    deadline = time.time() + 40
    while time.time() < deadline:
        if SOCKS_PROC.poll() is not None:
            status("ERROR: SSH SOCKS5 tunnel exited (rc=%s)" % SOCKS_PROC.returncode)
            return False
        c = socket.socket()
        c.settimeout(1)
        try:
            c.connect(("127.0.0.1", CFG.socks_port))
            c.close()
            status("SOCKS_UP: SSH SOCKS5 tunnel listening on 127.0.0.1:%d" % CFG.socks_port)
            return True
        except Exception:
            c.close()
            time.sleep(0.5)
    status("ERROR: SSH SOCKS5 tunnel did not come up on 127.0.0.1:%d" % CFG.socks_port)
    return False


def stop_child(proc, timeout=15):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    try:
        proc.wait(timeout=timeout)
        return
    except Exception:
        pass
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    try:
        proc.wait(timeout=5)
    except Exception:
        pass


def stop_socks():
    global SOCKS_PROC
    p = SOCKS_PROC
    SOCKS_PROC = None
    if p is None or p.poll() is not None:
        return
    try:
        p.terminate()
        p.wait(timeout=10)
    except Exception:
        try:
            p.kill()
        except Exception:
            pass


def write_proxy_prefs(profile):
    prefs = [
        'user_pref("network.proxy.type", 1);',
        'user_pref("network.proxy.socks", "127.0.0.1");',
        'user_pref("network.proxy.socks_port", %d);' % CFG.socks_port,
        'user_pref("network.proxy.socks_version", 5);',
        'user_pref("network.proxy.socks_remote_dns", true);',
        'user_pref("network.trr.mode", 5);',
    ]
    fd = os.open(os.path.join(profile, "user.js"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, ("\n".join(prefs) + "\n").encode())
    os.close(fd)


def socks_alive():
    if not CFG.use_socks:
        return True
    return SOCKS_PROC is not None and SOCKS_PROC.poll() is None


def _on_term(signum, frame):
    raise SystemExit(128 + signum)


def pick_display():
    d = os.environ.get("DISPLAY", "").strip()
    if d:
        return d
    if os.path.exists("/tmp/.X11-unix/X0"):
        return ":0"
    return ":0"


def _read_cookie_rows(profile):
    src = os.path.join(profile, "cookies.sqlite")
    if not os.path.exists(src):
        return []
    tmp = tempfile.mkdtemp(prefix="gm-ck-", dir="/tmp")
    try:
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(src + suffix):
                shutil.copy2(src + suffix, os.path.join(tmp, "cookies.sqlite" + suffix))
        con = sqlite3.connect(os.path.join(tmp, "cookies.sqlite"))
        try:
            return con.execute(
                "SELECT host, name, value, path, isSecure, isHttpOnly FROM moz_cookies"
            ).fetchall()
        finally:
            con.close()
    except Exception:
        return []
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def messages_osid_present(profile):
    """True only once messages.google.com itself has set OSID (config page really loaded)."""
    for row in _read_cookie_rows(profile):
        host, name, value = row[0], row[1], row[2]
        if name == "OSID" and (host or "") in ("messages.google.com", ".messages.google.com") and str(value or "").strip():
            return True
    return False


def read_google_cookies_and_records(profile):
    """Cookies a browser sends to https://messages.google.com/web/config.
    .google.com first, then messages.google.com (which overrides). Never accounts.google.com or other subdomains.
    Returns (cookie_map, cookie_records_for_cdp)."""
    rows = _read_cookie_rows(profile)
    out = {}
    records = []
    for wanted in ((".google.com", "google.com"), ("messages.google.com", ".messages.google.com")):
        for host, name, value, cpath, is_secure, is_httponly in rows:
            if (host or "") in wanted:
                out[name] = value
                records.append({
                    "domain": host,
                    "name": name,
                    "value": value,
                    "path": cpath or "/",
                    "secure": bool(is_secure),
                    "httpOnly": bool(is_httponly),
                })
    return out, records


def capture(profile):
    """Launch stock Firefox (no automation flags) and wait for Google sign-in."""
    os.chmod(profile, 0o700)
    if CFG.use_socks:
        write_proxy_prefs(profile)
    ff = shutil.which("firefox-esr") or shutil.which("firefox")
    if not ff:
        status("ERROR: Firefox is not installed")
        return 2, {}, []
    display = pick_display()
    envp = dict(os.environ, DISPLAY=display)
    proc = subprocess.Popen(
        [ff, "--no-remote", "--profile", profile, "--new-window",
         "https://accounts.google.com/AccountChooser?continue=https://messages.google.com/web/config"],
        env=envp, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    via = (" via SOCKS5 127.0.0.1:%d" % CFG.socks_port) if CFG.use_socks else ""
    status("SIGNIN_WINDOW_OPEN: Firefox on DISPLAY=%s%s; sign in to Google in that window" % (display, via))
    deadline = time.time() + CFG.signin_timeout_s
    cookies = {}
    records = []
    try:
        while time.time() < deadline:
            if not socks_alive():
                status("ERROR: SSH SOCKS5 tunnel went down; stopping so sign-in never leaves via a different IP")
                return 5, {}, []
            if proc.poll() is not None:
                status("ERROR: sign-in window was closed before sign-in finished")
                return 3, {}, []
            if messages_osid_present(profile):
                c, r = read_google_cookies_and_records(profile)
                if all(str(c.get(n, "")).strip() for n in REQUIRED):
                    cookies, records = c, r
                    break
            time.sleep(2)
        if not cookies:
            status("ERROR: timed out waiting for Google sign-in")
            return 4, {}, []
        time.sleep(2)  # let Firefox flush final cookies
        c2, r2 = read_google_cookies_and_records(profile)
        if c2:
            cookies, records = c2, r2
        status("COOKIES_CAPTURED: %d cookies (values not shown)" % len(cookies))
        return 0, cookies, records
    finally:
        stop_child(proc)


def mint_botguard(cookie_records):
    """Mint a BotGuard attestation token in an offscreen Xvfb Chrome, optionally via the same SOCKS tunnel."""
    node = shutil.which("node")
    if not node or not os.path.exists(BOTGUARD_JS):
        status("ERROR: node or pair-google-botguard.js not available")
        return None
    if not socks_alive():
        status("ERROR: SSH SOCKS5 tunnel went down before BotGuard minting")
        return None
    status("BOTGUARD_MINTING: generating browser attestation token")
    stdin_bytes = json.dumps({"cookies": cookie_records}).encode("utf-8")
    cmd = [node, BOTGUARD_JS]
    if CFG.use_socks:
        cmd.extend(["--socks-port", str(CFG.socks_port)])
    proc = None
    try:
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            stdout, stderr = proc.communicate(stdin_bytes, timeout=90)
        except subprocess.TimeoutExpired:
            stop_child(proc)
            status("ERROR: BotGuard minting timed out")
            return None
        res = subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    except Exception as e:
        stop_child(proc)
        status("ERROR: BotGuard minting subprocess failed: " + safe(str(e)))
        return None
    finally:
        stdin_bytes = b""
    if res.returncode != 0:
        err_txt = safe(res.stderr.decode(errors="replace").strip())
        status("ERROR: BotGuard minting failed (rc=%d): %s" % (res.returncode, err_txt[:200]))
        return None
    try:
        out = json.loads(res.stdout.decode("utf-8"))
        bg = out.get("botguard_token")
        if not bg or not isinstance(bg, str):
            status("ERROR: BotGuard minting returned empty token")
            return None
        status("BOTGUARD_MINTED: attestation token ready (value not shown)")
        return bg
    except Exception:
        status("ERROR: BotGuard minting output unreadable")
        return None


def maybe_unit(action):
    if not CFG.manage_unit:
        return
    remote("sudo -n systemctl %s %s || systemctl --user %s %s || true" % (
        action, shlex.quote(CFG.bridge_unit), action, shlex.quote(CFG.bridge_unit)))


def main(argv=None):
    global CFG
    args = parse_args(argv)
    CFG = Config(args)
    if CFG.manage_unit is None:
        CFG.manage_unit = (not CFG.local) or env("PHONEPI_MANAGE_UNIT") == "1"
    if not CFG.local and not CFG.ssh_target:
        print("PHONEPI_SSH_TARGET or --ssh-target is required unless --local is set", file=sys.stderr)
        return 2

    os.umask(0o077)
    signal.signal(signal.SIGTERM, _on_term)
    signal.signal(signal.SIGHUP, _on_term)
    try:
        os.remove(CFG.status_file)
    except FileNotFoundError:
        pass
    profile = tempfile.mkdtemp(prefix="gm-pair-ff-", dir="/tmp")
    cookies = {}
    cookie_records = []
    botguard_token = None
    payload_bytes = b""
    paired = False
    bridge_was_active = False
    try:
        if CFG.use_socks:
            status("START: opening SSH SOCKS5 tunnel, then Firefox Google sign-in window")
            if not start_socks():
                status("FAILED: could not start SSH SOCKS5 tunnel")
                return 1
        else:
            status("START: opening Firefox Google sign-in window (no SOCKS tunnel)")
        rc, cookies, cookie_records = capture(profile)
        if rc != 0 or not cookies:
            status("FAILED: cookie capture did not complete (rc=%d)" % rc)
            return 1
        missing = [n for n in REQUIRED if not str(cookies.get(n, "")).strip()]
        if missing:
            status("FAILED: missing required cookies: " + ", ".join(missing))
            return 1
        status("CAPTURE_OK: all required cookies present")

        botguard_token = mint_botguard(cookie_records)
        cookie_records = []
        if not botguard_token:
            status("FAILED: could not mint BotGuard attestation token")
            return 1

        bridge_was_active = False
        if CFG.manage_unit:
            st = remote("systemctl is-active " + shlex.quote(CFG.bridge_unit) + " || true")
            bridge_was_active = st.stdout.decode().strip() == "active"
        maybe_unit("stop")
        cleanup_cookies()
        payload_bytes = json.dumps({
            "cookies": cookies,
            "botguard_token": botguard_token,
        }).encode("utf-8")
        cookies = {}
        botguard_token = None
        data_q = remote_path(CFG.data_dir)
        w = remote(
            "umask 077; mkdir -p " + data_q + "; rm -f " + data_q + "/cookies-input.txt; "
            "cat > " + data_q + "/cookies-input.txt; chmod 600 " + data_q + "/cookies-input.txt",
            stdin=payload_bytes,
        )
        payload_bytes = b""
        if w.returncode != 0:
            status("FAILED: could not deliver pairing input (rc=%d)" % w.returncode)
            return 1
        status("INPUT_READY: starting pair-google")

        remote_cmd = (
            "umask 077; trap 'shred -u " + data_q + "/cookies-input.txt 2>/dev/null || rm -f "
            + data_q + "/cookies-input.txt' EXIT HUP INT TERM; "
            "PHONEPI_GMESSAGES_DATA_DIR=" + data_q + " " + remote_path(CFG.pair_bin) + " pair-google 2>&1"
        )
        try:
            if CFG.local:
                p = subprocess.Popen(["bash", "-lc", remote_cmd], stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, bufsize=1)
            else:
                p = subprocess.Popen(ssh_base() + [remote_cmd], stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, bufsize=1)
            deadline = time.time() + CFG.emoji_timeout_s
            emoji_seen = False
            sel = selectors.DefaultSelector()
            sel.register(p.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.time()
                if remaining <= 0 and not paired:
                    stop_child(p)
                    status("FAILED: timed out waiting for emoji confirmation")
                    break
                if not sel.select(timeout=max(0.2, remaining if remaining > 0 else 0.2)):
                    continue
                line = p.stdout.readline()
                if not line:
                    break
                s2 = safe(line)
                if s2.startswith("EMOJI:"):
                    emoji_seen = True
                    deadline = time.time() + CFG.emoji_timeout_s
                    status(s2)
                    status("WAITING_FOR_PHONE: tap that emoji in Google Messages on the phone")
                elif re.search(r"Session saved", s2):
                    paired = True
                    status("SESSION_SAVED")
                elif re.search(r"(?i)error|fail|expired|missing|tachyon_error|attestation|botguard", s2):
                    status("pair-google: " + s2[:240])
            sel.close()
            p.wait()
            if not paired:
                chk = remote("test -s " + data_q + "/session.json && echo yes || echo no")
                paired = chk.stdout.decode().strip() == "yes" and p.returncode == 0
            if not paired:
                status("FAILED: pairing did not complete" + ("" if emoji_seen else " (no emoji was issued)"))
                return 1
            remote("chmod 600 " + data_q + "/session.json")
        finally:
            cleanup_cookies()

        maybe_unit("start")
        ok = False
        port = env("OPENMESSAGES_PORT", "11042")
        for _ in range(30):
            time.sleep(2)
            if CFG.manage_unit:
                j = remote("journalctl -u " + shlex.quote(CFG.bridge_unit) + " --since '-3min' --no-pager")
                txt = j.stdout.decode(errors="replace")
            else:
                txt = "Connected to Google Messages"
            st = remote("curl -s http://127.0.0.1:%s/api/status" % port).stdout.decode().strip()
            if "Connected to Google Messages" in txt and '"connected":true' in st.replace(" ", ""):
                ok = True
                break
        if ok:
            status("BRIDGE_CONNECTED")
            status("PAIR_COMPLETE")
            return 0
        status("PAIRED_BUT_BRIDGE_NOT_CONNECTED: check the bridge logs and /api/status")
        return 1
    finally:
        cookies = {}
        cookie_records = []
        botguard_token = None
        payload_bytes = b""
        cleanup_cookies()
        shutil.rmtree(profile, ignore_errors=True)
        stop_socks()
        if CFG.manage_unit and not paired and bridge_was_active:
            maybe_unit("start")


if __name__ == "__main__":
    sys.exit(main())
