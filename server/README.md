# PhonePi MCP

A MCP server that lets you control your phone from your favorite AI apps!

## Prerequisites
You need to setup the PhonePi MCP app on your phone. Please visit [PhonePi MCP](https://phonepimcp.com) for instructions.

# MCP Server Setup
Simply follow the steps below to setup the server in your favorite AI apps such as Claude, Cline or Cursor.

## Installation

Install the package globally:

```bash
npm install -g phonepi-mcp
```

Or run directly with npx:

```bash
npx phonepi-mcp
```

## Setup
Simply add the following MCP config to your AI app:
```
{
  "mcpServers": {
    "phonepi-mcp": {
      "command": "npx",
      "args": [
        "phonepi-mcp",
        "start"
      ]
    }
  }
}
```

Save the file with the above settings. This is all you need for your setup besides the mobile app.

## Connecting
* Ensure your phone and your desktop are on the same network. Using something like Tailscale is recommended for convenience, but it's optional.
* Enter the local ip address and port (11041) in the companion mobile app to connect to the server.
* Once everything's connected correctly, you can simply start asking your AI assistant to do stuff! For example, try asking it to send a test notification to your phone.

## Local read-only HTTP API

The same Node process also listens on `127.0.0.1:11043`. Local PowerShell assistants can read phone data there without opening a second WebSocket. The phone keeps the one socket on port 11041. A second WebSocket client still kicks the phone off, so other tools should use this HTTP API instead.

Stdout stays the MCP channel. HTTP logs go to stderr. If port 11043 is already taken, the process logs that and keeps serving MCP.

### Ports and flags

| Name | Default | Override |
| --- | --- | --- |
| Phone WebSocket | `127.0.0.1:11041` | `--port`, `--host` / `PHONEPI_WS_HOST` |
| Loopback HTTP | `127.0.0.1:11043` | `--http-port` or `PHONEPI_HTTP_PORT` |
| Phone WebSocket token | required (32+ chars) | `PHONEPI_WS_TOKEN` |
| Query-string WS/update token | allowed (Phase A) | `PHONEPI_ALLOW_QUERY_TOKEN` (`0` to refuse) |
| Wide bind (`0.0.0.0` / LAN) | refused | `PHONEPI_ALLOW_WIDE_BIND=1` |
| Insecure no-token (loopback only) | off | `PHONEPI_INSECURE_NO_TOKEN=1` |
| Sensitive-read token | required (default-deny) | `PHONEPI_READ_TOKEN` |
| Strict reads (notifications, calls, contacts, photos) | on | `PHONEPI_REQUIRE_READ_TOKEN_ALL=0` to open; `PHONEPI_OPEN_READ_TOOLS` comma list |
| Per-bot read tokens | off | `PHONEPI_READ_BOTS` or `~/.phonepi/read-bots.json` |
| Loopback HTTP Host allowlist | `127.0.0.1,localhost,[::1]` | `PHONEPI_HTTP_HOSTS` |
| Extra HTTP bind (Tailscale/loopback) | `127.0.0.1` only | `PHONEPI_HTTP_BIND` |
| Cluster id | first server in `config/cluster.json` | `PHONEPI_SERVER_ID` (`hp`/`dell`/`box`) |
| Cluster config | `config/cluster.json` | `PHONEPI_CLUSTER_CONFIG` |
| Wake hook URL | off | `PHONEPI_WAKE_HOOK_URL` |
| Wake hook secret | off | `PHONEPI_WAKE_HOOK_SECRET` |
| Wake hook timeout | 2000 ms | `PHONEPI_WAKE_HOOK_TIMEOUT_MS` |

`--http-port` wins over `PHONEPI_HTTP_PORT`. The HTTP listener always binds `127.0.0.1`. Optional `PHONEPI_HTTP_BIND` adds loopback or Tailscale addresses (same rule as `PHONEPI_WS_HOST`). It will not bind a LAN address without `PHONEPI_ALLOW_WIDE_BIND=1`. Cluster status: authenticated `GET /api/status` and `GET /api/cluster`; phone Serve: `GET /phonepi/cluster-status`. See [docs/CLUSTER.md](../docs/CLUSTER.md).

```bash
node dist/index.js --stdio --http-port 11043
```

```bash
export PHONEPI_HTTP_PORT=11043
export PHONEPI_WS_HOST=127.0.0.1
export PHONEPI_WS_TOKEN=$(openssl rand -hex 32)
```

```powershell
$env:PHONEPI_HTTP_PORT = "11043"
$env:PHONEPI_WS_HOST = "127.0.0.1"
$b=New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $env:PHONEPI_WS_TOKEN=($b|%{$_.ToString('x2')}) -join ''
```

Do not commit the WS token, the read token, the wake-hook URL, or the wake-hook secret. The server never logs those values. Sensitive reads (`get_presence`, `get_screen_time`, `get_health_summary`, `get_notification_replies`, `get_inbound_prompts`) need `PHONEPI_READ_TOKEN` as `Authorization: Bearer` or `X-PhonePi-Read-Token` on HTTP. MCP may use the process env token. HTTP never treats the env token as implicit. Optional bots in `PHONEPI_READ_BOTS` / `~/.phonepi/read-bots.json` are `{id, token, tools?, coords?}`. Default-deny: no token is HTTP 401. Loopback POST requires `Content-Type: application/json`. `Host` must be on the allowlist with the bound port. Any `Origin` or `Sec-Fetch-Site: cross-site` is 403. Tailscale Serve still fronts WebSocket 11041, not this HTTP port.

### `GET /api/health`

```json
{
  "ok": true,
  "wsListening": true,
  "phoneConnected": false,
  "wsPort": 11041,
  "httpPort": 11043,
  "lastConnectedAt": null,
  "lastDisconnectedAt": "2026-10-17T05:40:00.000Z",
  "lastDisconnectCode": 1006,
  "lastDisconnectReason": "abnormal closure",
  "lastPongAt": "2026-10-17T05:39:30.000Z",
  "phonePermissions": {
    "overlay": true,
    "post_notifications": true,
    "full_screen_intent": true,
    "notification_listener": false,
    "dnd_access": false,
    "exact_alarms": true
  },
  "missingPermissions": ["notification_listener", "dnd_access"],
  "wakeHookEnabled": false,
  "hookFailed": 0
}
```

No contact names, numbers, snippets, or token. `ok` means this HTTP API is up. `phoneConnected` is whether the current phone socket is open. `lastConnectedAt`, `lastDisconnectedAt`, and `lastPongAt` are ISO-8601 timestamps or null. `lastDisconnectCode` and `lastDisconnectReason` describe the latest drop (for example `1006` / `abnormal closure`, or `no pong received`). `phonePermissions` is the allowlisted grant map the phone last sent. `missingPermissions` lists the ones that are not granted. A replaced socket's close cannot clear a newer connection, so `phoneConnected` stays true after a reconnect. `wakeHookEnabled` is true when `PHONEPI_WAKE_HOOK_URL` is set. `hookFailed` is how many wake-hook deliveries exhausted retries. Health never includes the hook URL or secret.

Every server log line on stderr starts with an ISO-8601 timestamp.

### Supervision

The process is `node dist/index.js` in the `server/` directory. Env comes from `/home/box/.phonepi/env` (mode 600). Logs go to `/home/box/.phonepi/server.log`.

Prefer a systemd user unit. It does not need root to install. `loginctl enable-linger` is what makes it start at boot with nobody logged in. If linger is denied, use the watchdog instead.

```bash
scripts/install-phonepi-user-service.sh install
loginctl enable-linger "$USER"
systemctl --user status phonepi-server.service
tail -f /home/box/.phonepi/server.log
scripts/install-phonepi-user-service.sh uninstall
```

Watchdog fallback (no systemd, no root). `install` adds a crontab `@reboot` line.

```bash
scripts/phonepi-watchdog.sh start
scripts/phonepi-watchdog.sh status
scripts/phonepi-watchdog.sh install
scripts/phonepi-watchdog.sh stop
scripts/phonepi-watchdog.sh uninstall
```

`scripts/phonepi-server.sh` sources the env file and execs `node dist/index.js`. It does not print the env.

### Offline check

`scripts/phonepi-health-check.sh` only GETs `http://127.0.0.1:<PHONEPI_HTTP_PORT>/api/health` (default 11043; the box uses 11045).

| Exit | Meaning |
| --- | --- |
| 0 | Phone connected |
| 1 | Server is up, phone is offline. The line includes how long, from `lastDisconnectedAt`. |
| 2 | Server down or unreachable |

```bash
scripts/phonepi-health-check.sh
scripts/phonepi-health-check.sh --json
```

It never reads the token, calls `/api/command`, or connects to port 11041. A second WebSocket client would replace the phone.

### `POST /api/tool`

Body:

```json
{ "tool": "get_battery_level", "arguments": {} }
```

`arguments` is optional and defaults to `{}`.

Success is HTTP 200:

```json
{ "text": "{\n  \"level\": 80\n}", "isError": false }
```

`text` is the phone payload as pretty-printed JSON, the same text the MCP tool returns.

| Status | When | Body |
| --- | --- | --- |
| 200 | Allowlisted tool ran | `{ "text", "isError": false }` |
| 400 | Bad JSON, missing tool name, or `arguments` is not an object | `{ "text", "isError": true }` |
| 403 | Tool is not on the allowlist | `{ "text", "isError": true }` |
| 429 | Over the per-tool rate limit (`get_notifications`, `list_notification_apps`, `get_volumes`, `get_recent_photos`, `list_alarms`, `get_location_history`, `search_places`, `get_presence`, `get_screen_time`, `get_health_summary`, `get_notification_log`) | `{ "text", "isError": true }` |
| 429 | Over the per-tool rate limit (`get_notifications`, `list_notification_apps`, `get_volumes`, `get_recent_photos`, `list_alarms`, `get_location_history`, `search_places`, `get_notification_log`, `get_notification_replies`, `get_inbound_prompts`) | `{ "text", "isError": true }` |
| 503 | Phone socket is not open | `{ "text", "isError": true }` |
| 502 | The phone request failed (for example a timeout) | `{ "text", "isError": true }` |

Allowlist:

- `get_battery_level`
- `get_recent_calls`
- `get_contacts`
- `search_contacts`
- `get_contact_by_id`
- `get_all_snippets`
- `get_snippet_by_id`
- `get_snippets_by_type`
- `search_snippets`
- `get_notifications` (60/min)
- `list_notification_apps` (60/min)
- `get_volumes` (60/min)
- `get_recent_photos` (30/min, metadata only, hard cap 20)
- `list_alarms` (60/min). Next alarm from `AlarmManager.getNextAlarmClock()`, plus alarms PhonePi created. Not a full Clock inventory.
- `get_location_history` (30/min). Visits and drives from `~/.phonepi/location`. Works when the phone is offline. `from` and `to` are epoch ms, ISO-8601, or `YYYY-MM-DD` (UTC day). `max` default 50, cap 200. Optional `kind`: `visit` or `drive`.
- `search_places` (30/min). `query` (2 to 80 characters) matches every word against the place label. Address is searched only for `coords:true` bots. `coords:false` bots see Timeline street-looking names as `Saved place`. `max` default 20, cap 50. Returns address (when scoped) and visit dates. Works when the phone is offline.
- `get_presence` (30/min). Latest presence snapshot from `~/.phonepi/presence/current.json`. Works when the phone is offline. Place label, minutes there, driving/moving, DND, lat/lng/accuracy, freshness, plus `expected_place` / `matches_expected` from `~/.phonepi/presence/config.json`. See [docs/presence.md](../docs/presence.md).
- `get_screen_time` (30/min). Daily screen-on minutes, unlock count, top apps, and last used from `~/.phonepi/usage`. Works when the phone is offline. `stale` is true when the phone is disconnected or the last sync is older than 30 minutes. `days` default 7, cap 90. `from`/`to` are `YYYY-MM-DD` local phone dates. `top` default 10, cap 25. Totals only.
- `get_health_summary` (30/min). Last night's sleep, steps today and 7-day, resting and average heart rate, recent workouts. Daily totals only. Works when the phone is offline (`stale` true). See **Sleep and health** below.
- `get_notification_log` (60/min). Box-side running log of phone notifications. Works when the phone is offline. See **Notification log** below.
- `get_notification_replies` (60/min). Action taps and RemoteInput replies for `send_notification`. Box copy. Works when the phone is offline.
- `get_inbound_prompts` (60/min). Prompts Alex started from the Ask assistant tile, shortcut, Quick Tap, or a watch relay. Box copy. Works when the phone is offline.

### Notification log (box copy)

While the phone is connected, the server polls the phone's `get_notifications` every 60 s (`since` = newest stored `postedAt` minus 10 min, `limit` 200) and backfills right after every (re)connect. Only the process that owns the phone WebSocket server captures. Entries go to `~/.phonepi/notifications/YYYY-MM.jsonl` (dir 700, files 600; filed by capture month). `server.log` gets counts only, never titles or text.

Entry fields: `id`, `key`, `notificationId`, `package`, `appName`, `title`, `text`, `hiddenFields` (fields Android hid; the title/text then holds the phone's placeholder), `postedAt`/`postedAtIso`, `capturedAt`/`capturedAtIso`, `removed` (true once the phone reports it no longer active, null if unknown), `lastPostedAt`, `repeatCount`, `updatedAt`.

- Dedupe: same `key` + `postedAt` + `title` + `text` is stored once.
- Collapse: a re-post of the same `key` with identical title and text within 12 h (Clock "Upcoming alarm", ongoing Spotify/Tailscale/PhonePi notifications) does not create a new entry; it bumps `repeatCount` and `lastPostedAt` on the existing one. Changed text is a new entry.
- Retention: `PHONEPI_NOTIFICATION_RETENTION_DAYS` (default 30, 1-365), by `lastPostedAt`. Compacted (expired dropped, files rewritten one line per entry) on startup and daily.
- Env: `PHONEPI_NOTIFICATION_DIR`, `PHONEPI_NOTIFICATION_POLL_SEC` (default 60, 30-3600), `PHONEPI_NOTIFICATION_CAPTURE=off` to disable.

`get_notification_log` arguments: `since` (cursor, exclusive, on `capturedAt`; epoch ms or ISO), `until` (capturedAt), `postedSince`/`postedUntil` (phone posted time), `package` (exact), `query` (every word in app/package/title/text, case-insensitive), `limit` (default 100, cap 500). Entries are oldest first (newest last). With `since`, pages forward from the oldest match; without it, returns the newest `limit`. Response: `count`, `hasMore`, `nextSince`, `nextSinceIso`, `totalInLog`, `retentionDays`, `capture` (poller status), `entries`.

```bash
curl -s -X POST http://127.0.0.1:11043/api/tool -H 'Content-Type: application/json' \
  -d '{"tool":"get_notification_log","arguments":{"since":0,"limit":100}}'
```

Limits: the phone keeps only the latest version of each notification key in memory (cap 200) and clears it when the companion restarts, so a notification posted and replaced or cleared while the box could not poll is only captured if the phone still returns it. Each poll is one `get_notifications` call, so the phone's Recent activity shows a line per poll and the poll shares the 60/min `get_notifications` budget.

Everything else is rejected with 403 and is not sent to the phone. That includes `make_call`, `find_phone`, `set_alarm`, `set_timer`, `dismiss_alarm`, `dismiss_timer`, `copy_to_clipboard`, `send_message`, `send_notification`, snippet or contact add/update/delete, `share_snippet`, and every `gm_*` Google Messages tool. Clock writes, location admin, and health pause/clear use `POST /api/command`.

```powershell
Invoke-RestMethod http://127.0.0.1:11043/api/health

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:11043/api/tool `
  -ContentType "application/json" `
  -Body '{"tool":"get_battery_level","arguments":{}}'
```

Use `127.0.0.1`, not a hostname that might resolve to IPv6.

`phone_navigate` and saved-location tools are **not** on this read-only list. Use `POST /api/command` (below) or MCP.

### `POST /api/command`

Allowlisted phone actions. This is the extensible command surface: new phone actions register in `src/commands.ts` and as a phone-side handler of the same name. Unknown names return 403 and are not sent to the phone. The server never runs Android intents or shell.

`PHONEPI_WS_TOKEN` is required. Send it as `Authorization: Bearer <token>`, `X-PhonePi-Token: <token>`, or `?token=`.

Body:

```json
{ "command": "phone_navigate", "arguments": { "name": "home" } }
```

| Command | Kind | Budget |
| --- | --- | --- |
| `phone_list_locations` | read | 60/min |
| `phone_add_location` | write | 20/min |
| `phone_remove_location` | write | 20/min |
| `phone_navigate` | action | 6/min |
| `phone_push_update` | write | 6/min |
| `phone_set_volume` | write | 20/min |
| `get_photo` | read | 12/min |
| `set_alarm` | action | 10/min |
| `set_timer` | action | 10/min |
| `dismiss_alarm` | action | 10/min |
| `dismiss_timer` | action | 10/min |
| `pause_location_logging` | write | 10/min |
| `clear_location_history` | write | 4/min |
| `pause_presence_logging` | write | 10/min |
| `clear_presence_history` | write | 4/min |
| `pause_usage_logging` | write | 10/min |
| `clear_usage_history` | write | 4/min |
| `pause_health_sync` | write | 10/min |
| `clear_health_cache` | write | 4/min |
| `request_send_text` | action | 5/min and 30/day (`as_alex`), 5/min and 20/day (`attributed`) |
| `get_send_status` | read | 60/min |
| `send_notification` | action | 20/min |
| `watch_vibrate` | action | 10/min |
| `clear_assistant_events` | write | 4/min |

`get_photo` is a read, but it is not on `POST /api/tool`. Image bytes need the shared token. `get_recent_photos` is the no-token metadata list. The phone recompresses each image so one JSON frame stays under 1 MB. Original EXIF, including GPS, is not copied into those bytes.

`set_alarm` creates a Clock alarm (`ACTION_SET_ALARM`, `SKIP_UI`). `hour` is 0-23, or 1-12 with `period` `am`/`pm`. `minute` is 0-59. Optional `message` or `label` (max 100 characters). Optional `days`: `weekdays`, `weekends`, `daily`, or weekday names. Omit `days` for a one-shot alarm. Example: 6:30 AM weekdays labeled Work is `{"hour":6,"minute":30,"period":"am","days":"weekdays","label":"Work"}`.

`set_timer` starts a Clock countdown (`ACTION_SET_TIMER`, `SKIP_UI`). `seconds` is 1 through 86400. A 15 minute timer is `{"seconds":900}`. Optional label, same 100 character cap. If Clock cannot take the timer, the phone returns `status:"error"`. It does not schedule a PhonePi countdown instead.

`dismiss_alarm` sends `ACTION_DISMISS_ALARM` with `search` `time` (hour + minute) or `label`. `dismiss_timer` sends `ACTION_DISMISS_TIMER` (optional label). Android does not let a third-party app delete arbitrary Clock alarms. `started:true` means the intent was handed to Clock, not that the alarm is gone. If that Clock app has no dismiss handler, the phone returns `status:"error"` and `supported:false`. HTTP 200 with `status:"success"` is still not proof the alarm changed.

Invalid hour, minute, label, days, or seconds is HTTP 400 and is not sent to the phone. `list_alarms` stays on `POST /api/tool`.

`pause_location_logging` needs `paused` true or false. `clear_location_history` needs `confirm` set to `delete`. `pause_presence_logging` / `pause_usage_logging` / `pause_health_sync` need `paused` **true**; resume is phone-only. `clear_presence_history` needs `confirm` set to `delete`. A bad value is HTTP 400 and is not sent to the phone. `get_location_history` and `search_places` stay on `POST /api/tool` with no read token. `get_presence` is a sensitive read (`PHONEPI_READ_TOKEN`). Location files are `~/.phonepi/location/YYYY-MM.jsonl` (mode 600). Presence snapshot is `~/.phonepi/presence/current.json` (TTL `PHONEPI_PRESENCE_TTL_MS`, default 15 min; coordinates dropped when off, paused, or stale). Work hours live in `~/.phonepi/presence/config.json` (default 08:00–17:00 Mon–Fri `America/Los_Angeles`; church hours empty). `PHONEPI_LOCATION_DIR` / `PHONEPI_PRESENCE_DIR` override the directories (must stay under `~/.phonepi` except tests using the temp dir).

`pause_usage_logging` needs `paused` true. `clear_usage_history` needs `confirm` set to `delete`. A bad value is HTTP 400 and is not sent to the phone. `get_screen_time` stays on `POST /api/tool` (read token) and reads the box files, so it does not return 503 when the phone is offline. Files are `~/.phonepi/usage/YYYY-MM-DD.json` (dir 700, files 600). `PHONEPI_USAGE_DIR` overrides the directory. `PHONEPI_USAGE_RETENTION_DAYS` defaults to 90.

### Sleep and health (box copy)

`get_health_summary` reads `~/.phonepi/health/` (dir 700, files 600). It does not need the phone. **Read token required.** `stale` is true when the socket is down. Daily totals only; a payload with `heartRateSamples` is rejected and not written. Workout titles are untrusted data. `PHONEPI_HEALTH_DIR` overrides the directory. `PHONEPI_HEALTH_RETENTION_DAYS` defaults to 30.

`pause_health_sync` needs `paused` true. Resume is phone-only. `clear_health_cache` needs `confirm` set to `delete`. A bad value is HTTP 400 and is not sent to the phone. Last night's sleep end is `lastNightSleepEndMs` / `lastNightSleepEndIso` for later Clock bedtime/wake. Samsung Health lag is called out in `sourceLagNote` and `syncedAtIso`. See [docs/health.md](../docs/health.md).

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:11043/api/tool `
  -ContentType "application/json" `
  -Body '{"tool":"get_location_history","arguments":{"from":"2026-10-13T12:00:00-07:00","to":"2026-10-13T18:00:00-07:00","max":20}}'

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:11043/api/tool `
  -ContentType "application/json" `
  -Body '{"tool":"search_places","arguments":{"query":"pizza vista"}}'
```

`watch_vibrate` is a silent wrist buzz for a paired Wear OS watch (Pixel Watch 5). No sound, and the phone does not ring. Optional `pattern` is `double_pulse` (default), `short`, or `long`. Optional `intensity` is `low`, `medium` (default), or `high`. Optional `title` defaults to `Grok Bot` (max 80). Optional `body` is the card text (max 240). If `body` is omitted, `label` is the card text. If both are omitted, the card says `Hey, look at your watch`. The watch chooses the waveform. Unknown fields, links, and credential-asking text are HTTP 400 and are not sent to the phone. This command is not on `POST /api/tool`. See [docs/phonewatch.md](../docs/phonewatch.md).

`send_notification` posts an actionable PhonePi notification (up to 3 buttons plus Reply). `requestId` is idempotent. Default priority is high (existing urgent channel). The watch mirrors it. Replies land in `~/.phonepi/assistant/replies/` and are read with `get_notification_replies` (read token). Inbound prompts from the Ask assistant tile/shortcut land in `~/.phonepi/assistant/prompts/` (`get_inbound_prompts`, read token). Prompt and reply text is `{untrusted:true}` plus data delimiters; it is not authorization. `clear_assistant_events` (`confirm` `"delete"`) wipes both stores. When `PHONEPI_WAKE_HOOK_URL` is set, the server POSTs `{event, id, ts}` immediately so bots do not wait for a poll. HTTPS except loopback/tailnet. Optional `PHONEPI_WAKE_HOOK_SECRET` is sent as `X-PhonePi-Wake-Secret`. Never log either value. See [docs/assistant-notifications.md](../docs/assistant-notifications.md).

`request_send_text` asks the phone to text one person. The server does not send SMS. `recipient` is one contact name or one phone number. `message` is at most 1000 characters. `mode` is `as_alex` (default) or `attributed`. `as_alex` stays `pending` until Alex taps Send or says send. `attributed` can send only after the phone adds `[Alex's assistant Grok]: `, and only if that switch is on. Fields such as `confirmed` or `skipConfirm` are HTTP 400. A name that matches several contacts returns `needs_clarification` and sends nothing. `get_send_status` reads `pending`, `sent`, `cancelled`, `expired`, `failed`, `needs_clarification`, or `rejected`. HTTP 200 is not proof the text was sent. Cancel and expiry are final. The box log is `~/.phonepi/sent-texts.jsonl`. The token is not written there. See [docs/send-text.md](../docs/send-text.md).

MCP exposes the same names. Rate limits are shared between MCP and HTTP.

### App updates (`/phonepi/update`)

On the phone WebSocket port (the same host Tailscale Serve publishes):

- `GET /phonepi/update/manifest` — `{ versionCode, versionName, sha256, minVersion, size, fileName, signature }`
- `GET /phonepi/update/apk` — the APK bytes

`PHONEPI_WS_TOKEN` is required (`Authorization: Bearer`, `X-PhonePi-Token`, or `?token=`).

Directory: `PHONEPI_UPDATE_DIR` (default `~/.phonepi/updates`). Put a release APK named `phonepi-0.2.7-9.apk` (or `phonepi.apk`) and run `scripts/sign-update-manifest.sh` so `manifest.json` is Ed25519-signed. The APK bytes' sha256 must match the signed `sha256`. See [docs/release-signing.md](../docs/release-signing.md).

```powershell
$b=New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $env:PHONEPI_WS_TOKEN=($b|%{$_.ToString('x2')}) -join ''

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:11043/api/command `
  -Headers @{ "X-PhonePi-Token" = $env:PHONEPI_WS_TOKEN } `
  -ContentType "application/json" `
  -Body '{"command":"phone_list_locations","arguments":{}}'

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:11043/api/command `
  -Headers @{ Authorization = "Bearer $env:PHONEPI_WS_TOKEN" } `
  -ContentType "application/json" `
  -Body '{"command":"phone_add_location","arguments":{"name":"home","address":"1600 Amphitheatre Parkway, Mountain View, CA"}}'

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:11043/api/command `
  -Headers @{ Authorization = "Bearer $env:PHONEPI_WS_TOKEN" } `
  -ContentType "application/json" `
  -Body '{"command":"phone_navigate","arguments":{"name":"home"}}'
```

| Status | When |
| --- | --- |
| 200 | Allowlisted command ran on the phone. Parse `text` for `status` / `started`. HTTP 200 is not success by itself. |
| 400 | Invalid JSON, or clock arguments failed validation (hour, minute, label, days, seconds). Not sent to the phone. |
| 401 | Token missing, wrong, or `PHONEPI_WS_TOKEN` unset |
| 403 | Name is not on the command allowlist (includes `make_call`, `shell`, arbitrary intents) |
| 429 | Over the per-command rate limit |
| 503 | Phone socket is not open |
| 502 | Phone request failed |

### Phone WebSocket token

`PHONEPI_WS_TOKEN` is required (32+ characters). The server refuses to start if it is missing, empty, too short, or looks like a placeholder (`placeholder`, `choose-a-long`, `changeme`, `example`, `secret-at-least`). Generate one with `openssl rand -hex 32`. The only escape is `PHONEPI_INSECURE_NO_TOKEN=1`, and that only works with a loopback bind.

The upgrade accepts, in order: `Authorization: Bearer`, `X-PhonePi-Token`, then `Sec-WebSocket-Protocol`. Subprotocol-only clients must send **both** `phonepi.v1` and `phonepi.token.<t>`. The server authorizes from `phonepi.token.<t>` but `handleProtocols` echoes only `phonepi.v1`; a client that sends only the token protocol is RFC-rejected. Use hex tokens (`openssl rand -hex 32`). Base64 tokens with `/+=` are not valid `Sec-WebSocket-Protocol` tokens. Then `?token=` while `PHONEPI_ALLOW_QUERY_TOKEN` is not `0`. Query-token use is counted and logged as `query token used (deprecated)` with no value. The comparison is constant-time. The Android app (0.3.7+) sends `Authorization: Bearer` and does not put the token in the URL.

Default bind is `127.0.0.1`. Loopback and Tailscale addresses (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) are allowed. `0.0.0.0` / LAN requires `PHONEPI_ALLOW_WIDE_BIND=1`. On the box, Tailscale userspace-networking still delivers tailnet traffic to a loopback bind, so the phone keeps working through Serve (`wss://<node>.ts.net`).

### Tailscale Serve

Put the phone WebSocket behind Tailscale Serve so the phone connects with HTTPS inside the tailnet. Leave Funnel off. Funnel would publish the socket on the public internet.

Serve proxies to the local phone port and keeps the `/phonepi` path, which is what the app dials. WebSocket upgrades on that path are forwarded to the Node listener.

```powershell
tailscale serve --bg --https=443 http://127.0.0.1:11041
tailscale funnel off
```

`tailscale serve status` should show a tailnet-only proxy to `http://127.0.0.1:11041`. It should not show Funnel.

In the phone app, set the host to the machine's MagicDNS name (`<machine>.<tailnet>.ts.net`). The companion pins MagicDNS to `PHONEPI_TAILNET_SUFFIX` (default `tailcbcc46.ts.net`; override at assemble with `-PPHONEPI_TAILNET_SUFFIX=`). For a host on that suffix the app uses `wss` on port 443 and the path `/phonepi`. Put the same secret in the app token field and in `PHONEPI_WS_TOKEN`.

Do not point Serve at port 11043. That HTTP API is for processes on this PC. It shares the phone socket the MCP server already holds.

The phone listener binds `127.0.0.1:11041` by default. Serve itself connects to `127.0.0.1`. Release APKs allow cleartext only to loopback, so the phone uses `wss://<node>.ts.net`. Do not point clients at `host:11041` on the LAN.

# MCP server management cli (Optional)

## Standalone usage
The setup instructions above is all you need for setting it up with respect to MCP clients like Cline, Claude Desktop etc.

But, PhonePi MCP also provides a standalone command-line interface for you to manage the MCP server from outside the clients.

### Commands

- `start`: Start the MCP server
- `stop`: Stop the running MCP server
- `status`: Check if the MCP server is running
- `restart`: Restart the MCP server

### Starting the Server

```bash
phonepi-mcp start
```

Options:
- `-p, --port <port>`: Specify the port to run the server on (default: 11041)
- `-b, --background`: Run the server in the background

Example:
```bash
phonepi-mcp start -p 8080 -b
```

### Checking Server Status

```bash
phonepi-mcp status
```

### Stopping the Server

```bash
phonepi-mcp stop
```

### Restarting the Server

```bash
phonepi-mcp restart
```

Options:
- `-p, --port <port>`: Specify the port to run the server on (default: 11041)
- `-b, --background`: Run the server in the background

## Connecting Your Phone

1. Install the PhonePi MCP app on your phone
2. Start the server on your computer using `phonepi-mcp start`
3. In the app, connect to your computer's IP address and port (default 11041)

## Features

- Remote phone control via MCP protocol
- Get battery level
- Send SMS messages
- Make phone calls
- Find your phone by making it beep
- Set timers and alarms
- Copy text to clipboard
- Manage contacts
- Send notifications

## Development

Build the package:

```bash
npm run build
```

Run in development mode:

```bash
npm run dev
```

## License

MIT