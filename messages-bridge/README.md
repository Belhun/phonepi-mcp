# PhonePi Google Messages bridge

Wraps [openmessage](https://github.com/FreesoSaiFared/openmessage) (vendored under `vendor/openmessage`) for SMS + **RCS** history via Google Messages.

> **QR pairing no longer works and is not supported.** Pair with Google account sign-in + BotGuard (`pair-google`). Full steps: [docs/SETUP.md](../docs/SETUP.md).

## Prerequisites

- **Go 1.26+** ([install](https://go.dev/dl/)). `go.mod` pins 1.26 for `mautrix-gmessages` v0.2612.0
- **Google Messages** on your Android phone
- For automated pairing: Firefox, Node.js, Chrome or Chromium, and optionally Xvfb

## Build

Linux / macOS, from this directory:

```bash
go build -o phonepi-gmessages .
```

Windows, from repo root:

```powershell
.\messages-bridge\build.ps1
```

The binary is `messages-bridge/phonepi-gmessages` (`.exe` on Windows). It is not in the repo root.

## Pair (one time)

Do not run `pair`. That QR path is disabled.

Automated (recommended):

```bash
# Bridge on this machine
../scripts/pairing/pair-google-auto.sh --local

# Bridge on another host
export PHONEPI_SSH_TARGET=user@messages-host
export PHONEPI_SSH_KEY=$HOME/.ssh/id_ed25519
../scripts/pairing/pair-google-auto.sh
```

Manual:

```bash
../scripts/pairing/pair-google.sh /path/to/cookies-or-envelope.json
```

`pair-google` reads `cookies-input.txt` from the data dir. Input may be:

- a JSON cookie map
- a browser cURL command with a Cookie header
- an envelope: `{"cookies": {...}, "botguard_token": "..."}`

When Google returns TachyonError 49 (`ErrAttestationRequired`), include a BotGuard token. After cookies are accepted, the command prints `EMOJI: ...`. Tap that emoji in Google Messages on the phone.

Session saves to `~/.local/share/phonepi-gmessages/session.json` (Windows: `%USERPROFILE%\.local\share\phonepi-gmessages\session.json`). Treat that file as a secret. Cookie values are never logged.

## Run sync server

```bash
./phonepi-gmessages serve
```

Or from repo root on Windows: `.\serve-gmessages.ps1`

| Service | URL |
|---------|-----|
| Web UI | http://127.0.0.1:11042 |
| HTTP tool bridge | POST http://127.0.0.1:11042/api/tool |
| Tool list | GET http://127.0.0.1:11042/api/tools |
| Status | GET http://127.0.0.1:11042/api/status |

The PhonePi Node MCP server calls the tool bridge for `gm_*` tools. **No Android WebSocket required** for Google Messages reads.

The bridge listens on `127.0.0.1` by default. Override with `OPENMESSAGES_BIND`.

Set `OPENMESSAGES_READONLY=1` to refuse send/react/draft. A keyed loopback `send_message` is still allowed when `~/.phonepi/bridge-send.key` matches.

### Auto-start with MCP

When the PhonePi MCP server starts (`server/src/index.ts` → `ensureGmessagesSidecar`), it tries to launch the bridge automatically if:

1. The session file exists, and
2. Port `11042` (or `OPENMESSAGES_PORT`) is not already listening.

If the port is in use, MCP logs that the bridge is already running and does not spawn a second copy.

The sidecar is started **detached** and is **left running** when MCP shuts down so message sync keeps going.

## Environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `PHONEPI_GMESSAGES_DATA_DIR` | `~/.local/share/phonepi-gmessages` | SQLite DB + session |
| `OPENMESSAGES_PORT` | `11042` | HTTP port |
| `OPENMESSAGES_BIND` | `127.0.0.1` | Listen address |
| `OPENMESSAGES_READONLY` | off | Set `1` to enable the read-only HTTP guard |
| `PHONEPI_GMESSAGES_URL` | `http://127.0.0.1:11042` | Set on Node MCP server |
| `PHONEPI_DEFAULT_SIM_NUMBER` | (none) | Sender number used when a thread's SIM is ambiguous |

## Linux service and watchdog

From the repo root, after installing the binary:

```bash
sudo install -m 0755 ./messages-bridge/phonepi-gmessages /usr/local/bin/phonepi-gmessages
sudo PHONEPI_SERVICE_USER="$USER" PHONEPI_BRIDGE_BIN=/usr/local/bin/phonepi-gmessages \
  ./scripts/systemd/install-watchdog.sh
```

See [docs/SETUP.md](../docs/SETUP.md).

## Test a thread

1. Pair, then `phonepi-gmessages serve` (wait for backfill)
2. Open the web UI and find the conversation
3. Or via MCP: `gm_list_conversations` then `gm_get_conversation`
4. Or: `gm_search_messages` with query text from the chat
