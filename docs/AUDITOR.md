# PhonePi System Auditor

The Auditor watches phone-side changes and PhonePi actions in one timeline. It is built so more monitors can be added later without rewriting the app.

## What it watches

Default on:

- **Volume and audio.** Volume steps, ringer mode, Do Not Disturb, audio mode (`normal`, `in_call`, `in_communication`, and similar), output routing, playback, and microphone activity.
- **PhonePi actions.** Remote tool calls, local timers, message actions, find-phone start/stop, connection changes, and Auditor toggles.

Default off, toggle in the app:

- **System settings.** Brightness, auto-rotate, airplane mode, DND/`zen_mode`, Bluetooth, and Wi-Fi.
- **Bluetooth and headset.** ACL connect/disconnect, headset plug/unplug, and SCO audio state. Useful when a call jumps between earpiece, speaker, and Bluetooth.

Each event stores time, category, action, source, old and new values, optional foreground app, and a JSON details blob.

## Attribution

Android does not tell a normal app which other app moved the volume slider.

PhonePi tags a change as `source: phonepi` when PhonePi itself wrote audio state in the last two seconds. Every other change is `source: external_or_system`. That includes the user, Android, and other apps.

Optional **Usage Access** adds the current foreground package name. Grant it from the Auditor screen. PhonePi does not nag if you skip it.

## What Android cannot do without root

- Name the exact third-party app that changed volume
- Intercept another app's private method calls
- Read another app's internal audio policy decisions

The Auditor records the public system signals Android already broadcasts, plus PhonePi's own actions.

## How to use it

1. Open the PhonePi companion app.
2. Tap **Open Auditor**.
3. Leave **Volume and audio** and **PhonePi actions** on.
4. Turn on **System settings** or **Bluetooth and headset** if you want those streams.
5. Connect PhonePi so the foreground service keeps the Auditor running during calls.

The phone keeps the last 5,000 events or 14 days, whichever comes first. **Export JSONL** writes the current trail to a file you can share.

## Query from a bot

Call the read-only MCP tool `get_audit_log`.

Arguments:

- `since` — epoch milliseconds
- `category` — `volume`, `audio_mode`, `audio_routing`, `dnd`, `settings`, `connectivity`, or `phonepi_action`
- `source` — `phonepi` or `external_or_system`
- `limit` — default 50, cap 200

If the phone is connected, the tool reads the on-device Room store. If the phone is offline, the server returns events already synced to `~/.phonepi/phone-audit.jsonl`.

## Server files

- `~/.phonepi/audit.jsonl` — server-side tool, WebSocket, and sync activity
- `~/.phonepi/phone-audit.jsonl` — batched events uploaded by the phone

Both files use mode `0600`. Each log rotates at 5 MiB and keeps 5 files. Tokens, secrets, and binary blobs are redacted before write.

## Add a monitor later

1. Implement `AuditMonitor`.
2. Register it in `SystemAuditManager`.
3. The Auditor screen picks up the new toggle from the registry.

Keep new monitors default-off unless they are required for the volume investigation.
