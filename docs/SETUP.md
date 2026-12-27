# PhonePi end-to-end setup

This guide walks through a fresh PhonePi install: Android app, MCP server, Tailscale, Google Messages pairing, Linux services, wake hooks, and checks.

**Google Messages QR pairing no longer works and is not supported.** The only supported pairing method is Google account sign-in plus a BotGuard browser attestation token, then tapping the emoji on the phone.

Never commit `session.json`, cookies, tokens, `.env` files, HAR captures, or private keys.

## 1. What you need

- An Android phone with Google Messages
- A computer that will run the PhonePi MCP server and the Google Messages bridge
- Go 1.26+ to build the bridge (`go.mod` pins 1.26)
- Node.js 18+ for the MCP server
- Node.js 22+ for the automated pairing helper (`pair-google-botguard.js` uses the global `WebSocket`)
- Python 3, Firefox, Node, and Chrome/Chromium if you use the automated pairing wrapper
- Tailscale on the phone and the computer (recommended)

Default ports:

| Port | Service | Bind |
|------|---------|------|
| 11041 | PhonePi Android WebSocket | `0.0.0.0` (restrict with Tailscale or a firewall) |
| 11042 | Google Messages bridge HTTP | `127.0.0.1` |
| 11044 | Send gateway (optional) | `127.0.0.1` |

## 2. Clone and build

```bash
git clone https://github.com/Belhun/phonepi-mcp.git
cd phonepi-mcp

# Google Messages bridge
cd messages-bridge
go build -o phonepi-gmessages .
sudo install -m 0755 phonepi-gmessages /usr/local/bin/phonepi-gmessages
cd ..

# MCP server
cd server
npm ci
npm run build
cd ..
```

On Windows, `messages-bridge\build.ps1` writes `phonepi-gmessages.exe`.

## 3. Android app and Tailscale

1. Install the PhonePi companion app from this repo (`phonepi-android/`) or the project site.
2. Put the phone and the computer on the same Tailscale tailnet.
3. Start the MCP server so it listens on port 11041. See [server/README.md](../server/README.md).
4. In the app, enter the computer's Tailscale IP (or MagicDNS name) and port 11041.
5. Grant only the permissions you need. Message history from Google Messages does not require `READ_SMS`.

Keep the phone WebSocket on a private network. Tailscale is the usual way to do that.

## 4. Pair Google Messages (account sign-in + BotGuard)

QR device pairing is gone. Pair with the Google account that owns Messages.

Sign-in and `pair-google` should exit from the same public IP. If the bridge runs on a home server and you sign in from another machine, send the browser through an SSH SOCKS5 tunnel to that server.

### Automated wrapper (recommended)

Copy [scripts/pairing/.env.example](../scripts/pairing/.env.example) to a private file and set values. Do not commit that file.

Local pair, bridge on this machine:

```bash
./scripts/pairing/pair-google-auto.sh --local
```

Remote pair, bridge on another host:

```bash
export PHONEPI_SSH_TARGET=user@messages-host
export PHONEPI_SSH_KEY=$HOME/.ssh/id_ed25519
# Optional Tailscale userspace proxy:
# export PHONEPI_SSH_PROXY='tailscale --socket=$HOME/.phonepi/tailscale/tailscaled.sock nc %h %p'
./scripts/pairing/check-socks-ip.sh   # after START=1 if you want the script to open the tunnel
START=1 ./scripts/pairing/check-socks-ip.sh
./scripts/pairing/pair-google-auto.sh
```

The wrapper:

1. Opens stock Firefox for Google sign-in
2. Waits until `messages.google.com` sets the required cookies
3. Mints a BotGuard token in offscreen Chrome
4. Runs `phonepi-gmessages pair-google`
5. Prints `EMOJI: ...` only. Cookie and token values are never printed
6. Deletes the temporary Firefox profile and `cookies-input.txt`

On the phone, open Google Messages and tap the emoji shown in the terminal.

### Manual pair

1. In a private Firefox window, sign in at `https://messages.google.com/web/config`
2. Copy the request as cURL, or save a JSON cookie map with `SID`, `HSID`, `SSID`, `OSID`, `APISID`, and `SAPISID`
3. Mint a BotGuard token if Google returns TachyonError 49 / HTTP 403:

```bash
# The helper reads {"cookies":[{"domain":".google.com","name":"SID","value":"...","path":"/","secure":true,"httpOnly":false}, ...]}
# Redirect stdout to a private file. The token is printed to stdout.
node scripts/pairing/pair-google-botguard.js < cookies-for-botguard.json > botguard-token.json
chmod 600 botguard-token.json cookies-for-botguard.json
```

4. Write an envelope and pair:

```json
{"cookies": {"SID": "..."}, "botguard_token": "{...}"}
```

```bash
./scripts/pairing/pair-google.sh pair-input.json
```

`pair-google` also accepts a plain cookie JSON map or a cURL command. BotGuard is required when Google demands attestation.

The session lands in `~/.local/share/phonepi-gmessages/session.json` (mode 600). Treat it like Messages for Web access.

## 5. Run the bridge

```bash
phonepi-gmessages serve
```

Check:

```bash
curl -s http://127.0.0.1:11042/api/status
```

`connected` should be `true` after sync starts.

The bridge binds `127.0.0.1` by default (`OPENMESSAGES_BIND`). Set `OPENMESSAGES_READONLY=1` on a read-only copy. The send gateway then unlocks `send_message` with `~/.phonepi/bridge-send.key`.

Point the MCP server at the bridge:

```bash
export PHONEPI_GMESSAGES_URL=http://127.0.0.1:11042
```

## 6. systemd services and the stream-drop watchdog

On a Linux host that should keep the bridge up:

```bash
sudo PHONEPI_SERVICE_USER="$USER" \
  PHONEPI_BRIDGE_BIN=/usr/local/bin/phonepi-gmessages \
  ./scripts/systemd/install-watchdog.sh
```

That installs:

- `phonepi-gmessages.service`
- `phonepi-gmessages-watchdog.service`
- `phonepi-gmessages-watchdog.timer` (every 2 minutes)

The watchdog restarts the bridge when `/api/status` is down, `connected` is not true, or the journal shows `Stopped reading data from server` after the last `Listen recovered`. It waits 2 minutes after a start and 5 minutes between restarts.

If this host should watch only while it owns texting:

```bash
sudo PHONEPI_SERVICE_USER="$USER" PHONEPI_WATCHDOG_OWNER=primary \
  ./scripts/systemd/install-watchdog.sh
echo primary > ~/.phonepi/texting-owner
chmod 600 ~/.phonepi/texting-owner
```

Override unit name, port, and owner file with `PHONEPI_BRIDGE_UNIT`, `OPENMESSAGES_PORT`, and `PHONEPI_TEXTING_OWNER_FILE`.

## 7. Optional send gateway and remote owner

The send gateway listens on `127.0.0.1:11044`. Callers present `~/.phonepi/send-gateway.token` (32+ chars, mode 600). The bridge send key lives in `~/.phonepi/bridge-send.key` with the same rules. Create both before the first send:

```bash
mkdir -p ~/.phonepi
umask 077
python3 -c 'import secrets; print(secrets.token_hex(32))' > ~/.phonepi/send-gateway.token
python3 -c 'import secrets; print(secrets.token_hex(32))' > ~/.phonepi/bridge-send.key
chmod 600 ~/.phonepi/send-gateway.token ~/.phonepi/bridge-send.key
```

The gateway and the bridge must run as the same user so both can read `bridge-send.key`. `/health` only shows the process is up. Use an authenticated dry run to check send auth.

```bash
./scripts/start-send-gateway.sh start
curl -s http://127.0.0.1:11044/health
```

If another machine owns texting, set these on the secondary host:

```bash
export PHONEPI_REMOTE_TEXTING_OWNER=primary
export PHONEPI_SSH_TARGET=user@messages-host
export PHONEPI_SSH_KEY=$HOME/.ssh/id_ed25519
export PHONEPI_REMOTE_GET_TEXTS=/absolute/path/to/scripts/get-texts.py
echo primary > ~/.phonepi/texting-owner
```

Then `/send` and `/health` forward over SSH. `scripts/get-texts.py` does the same for reads. `scripts/restore-after-refresh.sh` skips the local bridge and the optional message watcher when the remote owner matches.

## 8. Wake hook

The MCP process can POST a tiny JSON body when a watched event happens. Set:

```bash
export PHONEPI_WAKE_HOOK_URL=https://bot.example/wake
export PHONEPI_WAKE_HOOK_SECRET='replace-with-a-long-random-secret'
```

The hook sends `X-PhonePi-Wake-Secret` and `Authorization: Bearer <secret>`. The body is only `event`, `id`, and `ts`. The URL and secret are never logged.

On current `main`, `server/src/wake-hook.ts` is the hook module plus tests. Wire it from the server that handles inbound prompts if that path is present on your branch.

## 9. Verify

1. Phone app shows connected to the MCP server
2. `curl -s http://127.0.0.1:11042/api/status` reports connected
3. MCP tool `gm_list_conversations` returns threads, including RCS
4. After a pairing, `session.json` exists and is mode 600
5. `systemctl status phonepi-gmessages` and `systemctl list-timers | grep phonepi` look healthy
6. Watchdog logs: `journalctl -t phonepi-gmessages-watchdog -n 20`

## 10. Troubleshooting

| Symptom | What to do |
|---------|------------|
| QR script exits immediately | Expected. Use `pair-google`. |
| `pair-google` fails with TachyonError 49 or attestation required | Mint a BotGuard token and retry. Sign-in IP and pair IP must match. |
| HTTP 403 during Gaia sign-in | Same as above. Refresh cookies from a new private-window sign-in. |
| SOCKS check prints `NOMATCH` | The tunnel is not exiting from the bridge host. Fix SSH/Tailscale before signing in. |
| Bridge starts then drops | Check `journalctl -u phonepi-gmessages`. The watchdog should restart a stuck stream. |
| `session.json` rejected after a Google logout | Re-pair. Old cookies are dead. |
| Send fails on a read-only bridge | Use the send gateway and a valid `bridge-send.key`, or set `OPENMESSAGES_READONLY=0` on a trusted local install. |
| Pairing wrapper cannot find Chrome | Set `CHROME_BIN` to the Chrome or Chromium binary. |

## Re-pair

1. Stop the bridge
2. Move `session.json` aside
3. Run the automated wrapper or the manual `pair-google` flow
4. Tap the new emoji on the phone
5. Start the bridge and confirm `/api/status`

See also [design/08-google-messages-pairing.md](../design/08-google-messages-pairing.md) and [messages-bridge/README.md](../messages-bridge/README.md).
