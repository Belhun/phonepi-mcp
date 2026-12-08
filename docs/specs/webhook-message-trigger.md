# Incoming-text webhook for Home · Phone & Texts

Status: **design only**. No code in this change. Server **1.0.30** (PR #18, merge `d3b2eb2e`) on `feat/app-server-failover`.

This is the contract for waking the Grok Bot routine **Home · Phone & Texts** the moment a real incoming SMS/RCS lands. It is not a build plan.

## Owner rules (do not weaken)

1. On the HP (cluster id `hp`, Tailscale `hp1`; default/primary), Google Messages sync keeps running as a background service.
2. When a message is **received**, PhonePi POSTs to that routine's private webhook.
3. That webhook is the **sole** trigger for the routine to read the latest message through Google Messages (`get-texts` tooling or PhonePi `gm_*`). No polling. No periodic or scheduled checks. No other trigger. It fires only on an actual received message. Never on outgoing or self-sent messages, read receipts, typing, or edits.

The existing three-times-a-day schedule is retired by the owner in Grok Bot after this is live. PhonePi does not delete Grok schedules. See [Rollout](#rollout-owner-minutes).

## Context

Three servers: HP (primary, meant to own texting), Dell mini (standby), cloud box (fallback). Google Messages pairs with **one machine at a time**, so exactly one **texting owner** runs the bridge. Cluster record: `~/.phonepi/texting-owner` `{owner, epoch}`. See [CLUSTER.md](../CLUSTER.md).

Texting stack on the owner (today, HP):

| Piece | Where |
| --- | --- |
| mautrix-gmessages / libgm | **v0.2611.0**, installed under `/opt/phonepi-gmessages` |
| Pair / read helpers | `pair-google.sh`, `get-texts.*` |
| Sync service | `phonepi-gmessages` (loopback `127.0.0.1:11042`) |
| Send path | `phonepi-send-gateway` (`127.0.0.1:11044`) |
| PhonePi Node | `phonepi-server` (not gated on texting ownership) |

Security already in the repo still applies: per-host tokens, never print webhook URLs or secrets, never set `OPENMESSAGES_READONLY=0`, do not set `OPENMESSAGES_READONLY=1` on the texting owner (leave it unset so the send gateway can forward `send_message`). No Tailscale Funnel.

Consumer: Grok Bot routine webhook. Each routine has a private HTTPS URL. A POST wakes it immediately. Auth is **both** the routine Bearer key and an HMAC-SHA256 signature of the body with that shared key. After the wake, the routine itself reads the full message. The payload is a pointer, not the conversation.

Sibling, not this feature: `PHONEPI_WAKE_HOOK_*` wakes bots for Ask assistant / notification replies ([assistant-notifications.md](../assistant-notifications.md)). Do not reuse those env names. Do not send text bodies on that hook either.

## Goal

HP keeps `phonepi-gmessages` running. One live incoming message → one signed POST to the Phone & Texts webhook → the routine reads that message. Standby machines stay silent. Default is **off** until the owner turns it on.

## Where the hook lives

Stock mautrix-gmessages v0.2611.0 has no "POST this HTTPS URL on inbound SMS" setting. Events are libgm long-poll → `EventHandler`. PhonePi's wrapper (`phonepi-gmessages` / openmessage) already handles `*libgm.WrappedMessage` in `vendor/openmessage/internal/client/events.go` and writes SQLite. It does not expose a live event stream today. `IsOld` exists on the event and is **not** stored in SQLite, so watching `messages.db` cannot tell a reconnect replay from a new message.

### Options

| | A. Bridge posts to Grok Bot | B. PhonePi listens, PhonePi posts | C. Poll `get-texts` / SQLite |
| --- | --- | --- | --- |
| Filter `IsOld` / `IsMe` | In Go, at the source | In Go, then PhonePi re-checks | Weak or impossible |
| Ownership / failover gate | Must be copied into Go | Already in PhonePi (`mayStartLocalBridge`) | N/A |
| Secrets | Grok URL + keys in the bridge process | Stay in `/etc/phonepi/env` with the other tokens | N/A |
| Retry / error log / health | New Go code | Same pattern as `wake-hook.ts` | Forbidden |

**C is out.** The owner forbids polling.

**Recommend B.** The bridge grows a **loopback event tap** only. PhonePi is the only process that talks to Grok Bot.

A is smaller if you ignore the cluster. It puts the Grok URL in `/opt/phonepi-gmessages`, duplicates the owner gate, and fires if someone starts the bridge on a standby by hand.

### Recommended shape

```
Google Messages
    → libgm long-poll (phonepi-gmessages on the texting owner)
    → EventHandler filter (incoming, live, not me)
    → loopback event tap (127.0.0.1:11042 only)
    → PhonePi text-wake listener (only if this node owns texting and the flag is on)
    → HTTPS POST to the Grok Bot routine webhook
    → routine reads the message via get-texts / gm_*
```

The tap is local. It is not the Grok webhook. Loopback `Host` only. No Funnel. No extra public port.

### Event feed (locked)

Owner decision 2026-12-07 PT: PhonePi subscribes to a live **SSE** stream on the bridge's loopback port (11042). Same process as today's `/api/tool`. Do not add a second Google Messages session. Do not use a Unix socket or a Go-to-PhonePi POST.

`GET /api/events` on `127.0.0.1:11042`. `Host` must be loopback. After the filter in the Go handler, each live inbound event is one SSE data line with at least `messageId`, `conversationId`, sender display name, timestamp, and group flag. No message body unless preview is on (and preview still defaults off).

**Catch-up.** The first SSE event (or a `Last-Event-ID` / `since` query) is a short list of **recent live** `messageId`s that already passed the inbound filter. Not backfill, not `IsOld`, not from-me. PhonePi uses this after a restart: skip ids already in `delivered.json`; for any remaining live id, run the normal delivery (ownership gate, group toggle, one POST cycle). Cap the list (suggested: last 50 live inbound ids, or about 15 minutes). Catch-up is resume, not a second trigger and not a poll.

**Access token.** The feed is locked down. `PHONEPI_TEXT_WAKE_FEED_TOKEN` (32+ hex, no placeholder words) is required on `GET /api/events` as `Authorization: Bearer` (or `X-PhonePi-Text-Wake-Feed-Token`). Missing or wrong token is 401. The bridge does not fall back to an open feed. PhonePi does not subscribe without the token.

Store and share this token the same way as the other secrets: mode-600 `/etc/phonepi/env` on HP and Dell, `~/.phonepi/env` on the box. Never print, log, or commit it. It is **its own** token. Do not reuse `PHONEPI_WS_TOKEN`, `PHONEPI_READ_TOKEN`, cluster admin/status tokens, `send-gateway.token`, the bridge send key, `PHONEPI_TEXT_WAKE_KEY`, or `PHONEPI_TEXT_WAKE_HMAC_SECRET`.

This token covers **`/api/events` only**. Do not put it on `/api/tool` / get-texts; those stay as they are on loopback.

Enabled with no feed token is a config error: log `text wake misconfigured` and do not subscribe.

## Event filter

Apply in the Go handler **before** the tap. PhonePi applies the same rules before POST. Both layers must agree.

Fire only when **all** of these hold:

- Event is `*libgm.WrappedMessage` (drop typing, conversation metadata, pairing, listen errors, presence, alerts).
- `evt.IsOld == false` (startup backfill, reconnect replay, mobile-database sync).
- `msg.GetSenderParticipant().GetIsMe() == false` (outgoing, other-device echo, self-sent).
- Status is a content-bearing inbound message. Drop `MESSAGE_DELETED`, read/delivery receipts, and reaction-only updates with no new body.
- `messageId` is non-empty and not already delivered or in flight.
- If the conversation is a group (`IsGroupChat` / stored `isGroup`): the phone-app group toggle is **on**. Default is off, so group inbound is dropped. See [Group inbound](#group-inbound-phone-toggle).

Never fire on:

- Messages Alex sent (phone, Messages for Web, or `phonepi-send-gateway`).
- Typing, receipts, reactions-only updates, conversation rename/mute.
- Edits (same `messageId`; dedupe makes a second POST a no-op).
- Bridge start, token refresh, or "phone not responding".
- Group inbound while the phone toggle is off, missing, or stale (fail closed).

Media-only **1:1** inbound still fires (it is a received message). The routine reads the thread.

### Group inbound (phone toggle)

Owner decision 2026-12-07 PT: whether group texts wake Phone & Texts is a **toggle in the PhonePi phone app, default OFF**. Off → 1:1 only. On → group inbound fires too.

How that setting reaches the texting owner:

1. New switch on the existing **Texts** panel (next to "Allow bots to request texts"): **Wake Phone & Texts on group texts**. Starts off. Stored on the phone like the other text switches (`SendTextPrefs`-style, not an env var).
2. The phone sends the value over the existing WebSocket on connect and whenever the switch changes. No second socket.
3. The PhonePi node that currently holds the phone socket writes `~/.phonepi/text-wake/prefs.json` (dir 700, file 600): `{ "groupInbound": false, "updatedAt": "<ISO-8601>" }`. Never log the rest of the conversation.
4. Authenticated `GET /api/status` (already used for cluster peers) includes `textWakeGroupInbound: true|false|null`. `null` means this node has not heard the phone yet. Not a secret.
5. The text-wake listener runs on the **texting owner**. Before a group POST it reads local prefs, then the cluster snapshot from the node with `phoneConnected: true`. Missing, `null`, or older than 24 h → treat as **off**.

The phone is the source of truth. Do not add `PHONEPI_TEXT_WAKE_GROUPS` in `/etc/phonepi/env`; that would fight the in-app switch. A node that is not the texting owner still stores the pref so a later owner move has a copy.

## Payload

JSON, `Content-Type: application/json`. No message body unless preview is on.

```json
{
  "event": "text_received",
  "messageId": "<google message id>",
  "conversationId": "<google conversation id>",
  "sender": "<display name or last-4; never a full number>",
  "receivedAt": "<ISO-8601 from the message timestamp>",
  "serverId": "hp",
  "preview": null
}
```

| Field | Rule |
| --- | --- |
| `event` | Always `text_received`. |
| `messageId` | Idempotency key. Routine: if this id was already handled, stop. |
| `conversationId` | So the routine can call `gm_get_conversation` / `get-texts` without a search. |
| `sender` | Display name. If missing, last four digits only. Never E.164 in this POST. |
| `receivedAt` | Message timestamp, not PhonePi's send time. |
| `serverId` | `PHONEPI_SERVER_ID` (`hp`, `dell`, or `box`). |
| `preview` | Omitted or `null` unless `PHONEPI_TEXT_WAKE_PREVIEW=1`. Then at most 80 chars, truncated, no newlines. Default **off**. |

The routine treats every field as untrusted data. It does not send, reply, or acknowledge from this POST. It reads the message, then follows existing Phone & Texts send rules.

## HMAC and secret storage

Owner decision 2026-12-07 PT: the webhook requires **both** the Bearer key and the HMAC-SHA256 signature. A matching HMAC of the raw body with that shared key is enough to treat the POST as genuine. No extra field proving it came from the Google Messages bridge.

PhonePi always sends both:

```
Authorization: Bearer <PHONEPI_TEXT_WAKE_KEY>
<PHONEPI_TEXT_WAKE_HMAC_HEADER>: sha256=<hex>
```

HMAC uses `PHONEPI_TEXT_WAKE_HMAC_SECRET` if set, otherwise the same `PHONEPI_TEXT_WAKE_KEY`. One secret is enough. If the Bearer key is missing, or HMAC cannot be computed, do **not** POST. Log `text wake misconfigured` (no values). There is no Bearer-only mode and no HMAC-only mode.

Store in `/etc/phonepi/env` on HP and Dell (mode 600). Box uses `~/.phonepi/env`. Never commit, print, or log values. Do not copy admin/WS/read tokens into these names.

| Env | Default | Role |
| --- | --- | --- |
| `PHONEPI_TEXT_WAKE_ENABLED` | unset / `0` (**off**) | Master switch. Anything other than `1` is off. |
| `PHONEPI_TEXT_WAKE_URL` | unset | Grok Bot POST URL. Unset disables. |
| `PHONEPI_TEXT_WAKE_KEY` | unset | Shared key. Sent as `Authorization: Bearer`. Also the HMAC key unless `PHONEPI_TEXT_WAKE_HMAC_SECRET` is set. |
| `PHONEPI_TEXT_WAKE_HMAC_SECRET` | unset (use the Bearer key) | Optional separate HMAC-SHA256 key. 32+ hex chars. No placeholder words. |
| `PHONEPI_TEXT_WAKE_HMAC_HEADER` | `X-PhonePi-Text-Wake-Signature` | Configurable header name. |
| `PHONEPI_TEXT_WAKE_FEED_TOKEN` | unset | SSE feed token for `GET /api/events` on 11042. 32+ hex. Its own secret. |
| `PHONEPI_TEXT_WAKE_TIMEOUT_MS` | `5000` | Clamp 500–15000. |
| `PHONEPI_TEXT_WAKE_PREVIEW` | unset / `0` | `1` includes `preview`. |
| `PHONEPI_TEXT_WAKE_PREVIEW_CHARS` | `80` | Clamp 16–160. Used only if preview is on. |

URL allowlist matches the existing wake hook: `https` required except loopback `127.0.0.0/8` and tailnet `100.64.0.0/10` / `*.ts.net`. Reject userinfo, link-local, metadata IPs, `*.internal`.

Signing:

1. Canonical body = exact JSON bytes about to be sent.
2. HMAC key = `PHONEPI_TEXT_WAKE_HMAC_SECRET` if set, else `PHONEPI_TEXT_WAKE_KEY`.
3. `hex = HMAC-SHA256(key, body)`.
4. Header value: `sha256=<hex>`.

Enabled with no URL, no Bearer key, no HMAC key, or no feed token is a config error: log `text wake misconfigured` (no values) and stay silent.

Never reuse `PHONEPI_WS_TOKEN`, `PHONEPI_READ_TOKEN`, cluster admin/status tokens, `send-gateway.token`, the bridge send key, the webhook key, the HMAC secret, or the feed token for each other.

## Delivery, retries, error log

Owner decision 2026-12-07 PT: a failed send is written to an error log with a **full error dump**, kept somewhere easy to find, with a clear signal that the send failed. **Nothing is resent**, automatically or by hand. No resend command. That avoids spamming Phone & Texts.

**One delivery cycle, not a resend.** For a given `messageId`, PhonePi may POST up to three times (immediate, then 1 s, then 4 s) only for connect error, network error, HTTP 5xx, or 429, and only while that id is still in flight and has never seen HTTP 200. Those tries are one delivery. They are not a second wake.

| Try | When | Wait before next |
| --- | --- | --- |
| 1 | Immediate | none |
| 2 | Connect error, network error, HTTP 5xx, 429 | 1 s |
| 3 | Same | 4 s |

Stop the cycle and never POST that `messageId` again when any of these happen:

- HTTP 200 (persist as delivered; Grok started a run, it did not necessarily finish).
- HTTP 401, 403, 404, or 400 (no 1 s / 4 s tries).
- Timeout after the request was written (outcome unknown; a later POST could start a second run).
- All three tries exhausted.

There is no resend command, no dead-letter replay, and no owner hand re-POST. The routine instruction still no-ops on a `messageId` it already handled.

Fire-and-forget: a hook failure never fails the bridge. Skip ids already delivered or in flight.

Cap delivered ids: 7 days or 10_000, whichever first. File `~/.phonepi/text-wake/delivered.json` (dir 700, file 600). Survive `phonepi-server` restart so a reboot does not re-wake ids that already got a 200.

**Error log** (easy to find): `~/.phonepi/text-wake/errors.jsonl` (dir 700, file 600). One JSON object per failed or uncertain `messageId`. Also write `text wake FAILED messageId=... lastStatus=...` to `server.log` so a tail of the server log is the clear signal. Increment `textWakeFailed` (or `textWakeLimited` on 429 / hourly cap) on `GET /api/health`.

Dump **does** include: `ts`, `messageId`, `conversationId`, `serverId`, `attempts`, `lastStatus` (HTTP code / `timeout` / `uncertain` / `network` / `connect`), error text from the HTTP client or Grok (stripped of URL/query), timing (`startedAt`, `elapsedMs` per try), and attempt details (status or error per try).

Dump **must never** include: webhook URL, Bearer key, HMAC secret, preview, message body, sender, or the signed JSON payload.

Grok Bot caps (today): 200 runs/hour per routine, 300 across all routines. A burst of inbound texts can hit that. Count `textWakeLimited` and write the error log. Do not coalesce ids (that hides messages). Do not add a PhonePi queue that later drains on a timer; that would be a second trigger.

## Failover

Only the machine that **owns texting** may fire. Everyone else stays silent, even if the flag is on and the URL is set.

| Node | Sync | Webhook |
| --- | --- | --- |
| HP, owner (default) | `phonepi-gmessages` running | May fire if enabled |
| Dell / box, not owner | Bridge not started | Listener must not POST |
| New owner after `phonepi-cluster texting-owner ... --confirm` | Start bridge + pair on the phone | May fire only after owner record matches `PHONEPI_SERVER_ID` and the flag is on |

Checks, in order, on every event:

1. `PHONEPI_TEXT_WAKE_ENABLED=1` and URL parse ok.
2. Local `~/.phonepi/texting-owner` `owner` equals `PHONEPI_SERVER_ID`.
3. Bridge is this process's local 11042 (no POST "on behalf of" a peer).

If ownership moves away: stop the listener first, then the existing transfer already stops the bridge. If a replica is stale, fail closed (no POST). `--force` does not punch a hole in this gate.

Dell is cold standby until enabled. Do not start `phonepi-gmessages` there to "warm" the webhook. Pairing a second machine unpairs HP.

## Config flags and defaults

Off until the owner sets `PHONEPI_TEXT_WAKE_ENABLED=1` **and** a valid URL. Missing flag = off. Empty URL = off.

Put the names in `/etc/phonepi/env` on **both HP and Dell** now. Dell keeps `PHONEPI_TEXT_WAKE_ENABLED=0` until it is the texting owner. Restart `phonepi-server` (and the bridge if the tap is compiled into it) after edits. systemd `EnvironmentFile=` already used by `phonepi-server` must be able to read the file. The box is not required to have a copy until it is the texting owner.

Preview stays off. Do not enable it "to debug." Use `messageId` + a manual `get-texts` read.

The group-inbound switch lives on the phone, default off. It is not an env flag.

This feature adds **no** cron, systemd timer, or Grok schedule.

## Logging and metrics

`GET /api/health` (existing token rules) gains counts only:

- `textWakeEnabled` (bool)
- `textWakeDelivered` (successful POSTs since process start)
- `textWakeFailed` (retries exhausted)
- `textWakeLimited` (Grok hourly limit / 429 exhausted)
- `textWakeDropped` (filtered: old / from-me / duplicate / group)

Health never includes the URL, keys, HMAC secret, preview, sender, or message body.

`server.log` / `phonepi-gmessages` logs: `text wake ok` / `text wake FAILED` / `text wake skip old|from_me|dup|not_owner|group`. `messageId` and `lastStatus` only on FAILED. Same rule as the assistant wake hook: never log the URL, key, HMAC secret, preview, or body.

`~/.phonepi/audit/cluster.jsonl` is not the error log. Cluster audit stays for pin/promote/owner moves. Failed wakes go only to `~/.phonepi/text-wake/errors.jsonl` plus the `text wake FAILED` line.

## Test plan

No live Grok URL in CI. Fake the POST target.

1. **Filter unit tests (Go + Node):** incoming live 1:1 → accept; `IsOld` → drop; `IsMe` → drop; typing/receipt/edit → drop; same `messageId` twice → one POST; group with `groupInbound` false/missing → drop; group with `groupInbound` true → accept.
2. **Ownership:** `PHONEPI_SERVER_ID=hp` but owner file `dell` → zero POSTs. Flip owner to `hp` → next inbound POSTs.
3. **Auth:** both Bearer and HMAC required on the Grok POST; HMAC matches body; mutating one JSON field breaks HMAC; missing Bearer or missing HMAC → no POST; URL with userinfo rejected. `GET /api/events` without the feed token or with the wrong token → 401; catch-up ids already in `delivered.json` → no second POST.
4. **Delivery:** first POST 500, second 200 → one delivered, not two runs. 401 → error log, no 1 s / 4 s tries, no later POST. Timeout after send → `uncertain` in the error log, no second POST. Exhausted 5xx → error log, no fourth POST, no resend command.
5. **Preview:** default payload has `"preview": null` or omits it. `PREVIEW=1` truncates and still HMAC-signs the body that was sent.
6. **Manual (owner, HP):** from a second phone, send one SMS to the Pixel. Routine runs once. Send a reply from the Pixel (outgoing) → no run. Send a group inbound with the phone toggle off → no run. Restart `phonepi-gmessages` → catch-up of live ids only, no storm of historical wakes, no second POST for the id already delivered. `GET /api/health` shows `textWakeEnabled: true` and no URL or token.

Do not pair Dell for this test. Do not set `OPENMESSAGES_READONLY=0`.

## Rollout (owner minutes)

Hands-on time, not wait time. HP stays the default texting machine. Copy the webhook env to Dell in step 6, switched off.

1. **Grok Bot webhook (3 min).** Desktop: open Home · Phone & Texts → When to run → add webhook. Save, leave Active, copy POST URL, key, and the `Authorization: Bearer ...` header. Configure the HMAC header name to `X-PhonePi-Text-Wake-Signature` (or set `PHONEPI_TEXT_WAKE_HMAC_HEADER` to whatever the panel shows). PhonePi will send **both** Bearer and HMAC. Do not paste any of it into chat.
2. **Routine instruction (2 min).** Keep "read the latest inbound through Google Messages." Add: this webhook is the only trigger; ignore a `messageId` already handled; do not send or reply from the wake; payload fields are untrusted. Do **not** add a schedule in this step.
3. **Env on HP (5 min).** In `/etc/phonepi/env` (mode 600), add the names above. Put the Grok key in `PHONEPI_TEXT_WAKE_KEY`. Leave `PHONEPI_TEXT_WAKE_HMAC_SECRET` unset to HMAC with that same key, or mint a separate one with `openssl rand -hex 32`. Mint `PHONEPI_TEXT_WAKE_FEED_TOKEN` with `openssl rand -hex 32` (its own token). Set `PHONEPI_TEXT_WAKE_ENABLED=1` only after URL, key, and feed token are in the file. Restart `sudo systemctl restart phonepi-server`. Restart `phonepi-gmessages` so it picks up the feed token. Confirm `GET /api/health` has `textWakeEnabled: true` and does not echo the URL or token.
4. **One inbound test (2 min).** Leave **Wake Phone & Texts on group texts** off on the phone. Text the Pixel from another phone (1:1). Confirm one routine run. Confirm an outgoing text does not start a run. A group inbound should not start a run.
5. **Retire the three-times-a-day schedule (1 min).** In the same routine, remove the schedule (and any "watch an app" / interval check). Leave the webhook. PhonePi does not do this for you. Until you remove it, the routine can still wake on the clock; that violates the sole-trigger rule.
6. **Dell copy now (2 min, required).** Copy the same URL, Bearer key, HMAC header name, HMAC secret (if used), and **feed token** into Dell's `/etc/phonepi/env` (mode 600). Set `PHONEPI_TEXT_WAKE_ENABLED=0` on Dell. HP stays the default texting owner. Dell has the copy only so it can take over if texting moves off the HP. The ownership gate still applies: Dell never fires unless it is the texting owner. Do not start `phonepi-gmessages` on Dell. Do not paste values into chat.

Rollback: set `PHONEPI_TEXT_WAKE_ENABLED=0` (or unset the URL) and restart `phonepi-server`. Optionally restore the Grok schedule. Bridge sync stays up; only the POST stops.

## Out of scope

- Sending or drafting from the wake (still `phonepi-send-gateway` / phone confirm).
- MCP resource notifications as a Grok trigger.
- Pairing automation.
- Funnel, extra bind addresses, or putting 11042 on Tailscale Serve.
- An unauthenticated `/api/events` feed, or putting the feed token on `/api/tool`.
- Changing `PHONEPI_WAKE_HOOK_*`.
- Reading message bodies in PhonePi logs.
- An env flag that overrides the phone group-inbound switch.
- A resend command or dead-letter replay. Failed ids stay in the error log only.

## Open questions

Closed 2026-12-07 PT: (1) Bearer **and** HMAC required; matching HMAC with the shared key is enough; no extra bridge-origin proof. (2) Group inbound is a phone-app toggle, default off. (3) Failed sends go to `~/.phonepi/text-wake/errors.jsonl` with a full dump minus secrets; nothing is resent, automatically or by hand. (4) Copy webhook env to Dell now with `PHONEPI_TEXT_WAKE_ENABLED=0`. (5) SSE feed on 11042 with a short catch-up of recent live ids; feed locked with `PHONEPI_TEXT_WAKE_FEED_TOKEN`.

1. **Q3 clarification.** Are the in-cycle 1 s / 4 s HTTP tries (connect error / 5xx / 429, same `messageId`, never seen 200) dropped too, or do they stay as one delivery? Spec currently keeps them as one delivery, not a resend.

## References

- [Grok Bot routine triggers (webhooks)](https://docs.grok.com/grok-bot/routine-triggers): POST + `Authorization: Bearer`; 200 starts a run.
- libgm `WrappedMessage.IsOld` and `SenderParticipant.IsMe` in mautrix-gmessages v0.2611.0 / vendored openmessage `internal/client/events.go`.
- Existing PhonePi wake hook: `server/src/wake-hook.ts`, [assistant-notifications.md](../assistant-notifications.md).
- Texting owner: `server/src/texting-owner.ts`, [CLUSTER.md](../CLUSTER.md).
