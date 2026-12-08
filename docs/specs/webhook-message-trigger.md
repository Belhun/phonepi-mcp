# Incoming-text webhook for Home · Phone & Texts

Status: **implemented** (server **1.0.32**, companion **0.3.9** / versionCode **21**). Contract for waking Home · Phone & Texts. Base: `feat/app-server-failover` (PR #18, merge `d3b2eb2e`).

This is the contract for waking the Grok Bot routine **Home · Phone & Texts** the moment a real incoming SMS/RCS lands. It is not a build plan.

## Owner rules (do not weaken)

1. On the HP (cluster id `hp`, Tailscale `hp1`; default/primary), Google Messages sync keeps running as a background service.
2. When a message is **received**, PhonePi POSTs to that routine's private webhook.
3. That webhook is the **sole** trigger for the routine to read the latest message through Google Messages (`get-texts` tooling or PhonePi `gm_*`). No polling. No periodic or scheduled checks. No other trigger. It fires only on an actual received message. Never on outgoing or self-sent messages, read receipts, typing, or edits.

The existing three-times-a-day schedule is retired by the owner in Grok Bot after this is live. PhonePi does not delete Grok schedules. See [Rollout](#rollout). Google Messages reads (`get-texts` / `gm_*`) and the event/error log stay readable on demand from the phone and by Phone & Texts whether the webhook is off, failing, or exhausted.

Two **received-message** exceptions to one-POST-per-message, both still tied to real inbound texts (not a clock):

- Per-conversation **burst debounce** (3 s reset, 30 s cap): one combined wake with a `messageIds` list.
- After a **bridge reconnect**: one batched catch-up wake for inbound texts that arrived while the listen was down. Startup history is never replayed. See [Reconnect catch-up](#reconnect-catch-up).

## Context

Three servers: HP (primary, meant to own texting), Dell mini (standby), cloud box (fallback). Google Messages pairs with **one machine at a time**, so exactly one **texting owner** runs the bridge. Cluster record: `~/.phonepi/texting-owner` `{owner, epoch}`. See [CLUSTER.md](../CLUSTER.md).

The box is Chief of Staff's computer. **No webhook setup is installed on the box** unless the owner later says otherwise. Helpers stay portable (they run on any other machine) and refuse `PHONEPI_SERVER_ID=box`.

Texting stack on the owner (today, HP):

| Piece | Where |
| --- | --- |
| mautrix-gmessages / libgm | **v0.2611.0**, installed under `/opt/phonepi-gmessages` |
| Pair / read helpers | `pair-google.sh`, `get-texts.*` |
| Sync service | `phonepi-gmessages` (loopback `127.0.0.1:11042`) |
| Send path | `phonepi-send-gateway` (`127.0.0.1:11044`) |
| PhonePi Node | `phonepi-server` (not gated on texting ownership) |

Security already in the repo still applies: per-host tokens, never print webhook URLs or secrets, never set `OPENMESSAGES_READONLY=0`, do not set `OPENMESSAGES_READONLY=1` on the texting owner (leave it unset so the send gateway can forward `send_message`). No Tailscale Funnel.

Consumer: Grok Bot routine webhook. Each routine has a private HTTPS URL. A POST wakes it immediately. Auth is **both** the routine Bearer key and an HMAC-SHA256 signature of the raw body with a **separate** HMAC secret (no fallback to the Bearer key). After the wake, the routine itself reads the full message. The payload is a pointer, not the conversation.

Sibling, not this feature: `PHONEPI_WAKE_HOOK_*` wakes bots for Ask assistant / notification replies ([assistant-notifications.md](../assistant-notifications.md)). Do not reuse those env names. Do not send text bodies on that hook either.

## Goal

HP keeps `phonepi-gmessages` running. Live inbound (after debounce / reconnect batch) → one signed POST to the Phone & Texts webhook → the routine reads that message. Standby machines stay silent. Default is **off** until Chief of Staff enables it after secrets are in place. The box is not a target.

## Secret ownership (Chief of Staff)

Owner decision 2026-12-07 PT: the owner's **Chief of Staff** assistant is **solely responsible** for webhook setup and for every secret in this feature: the event-feed token, the HMAC secret, and the webhook URL/key. No other bot or person handles them. The owner does no manual token work.

| Who | What |
| --- | --- |
| Owner | Adds the webhook trigger in the Grok routine panel. Submits the routine URL/key through a **secure secret form** (never chat). One test inbound text. Removes the old schedule. |
| Chief of Staff | Generates, stores, enables, and rotates all secrets. Writes mode-600 `/etc/phonepi/env` on HP and Dell. `systemctl try-restart` for `phonepi-server`, and for `phonepi-gmessages` only on the texting owner (never on Dell / `--standby`). Copies Grok URL/key/HMAC onto Dell with `PHONEPI_TEXT_WAKE_ENABLED=0`. Does **not** install on the box. |
| Coding agent | Writes helper **code** only. Never holds a real token, URL, or key. Never pastes values into chat, PRs, logs, or its VM. |

Grok URL/key reach Chief of Staff **only** through the secure secret form. Values never go into chat, PRs, logs, or the coding agent's VM.

**Feed token is per machine.** Chief of Staff runs the helper on that host over SSH (same path as today's PhonePi installs). The helper generates `PHONEPI_TEXT_WAKE_FEED_TOKEN` on the machine if missing (`openssl rand -hex 32`), writes it, and `try-restart`s `phonepi-server` (and `phonepi-gmessages` only on the texting owner). The token never leaves that host: not copied to Dell, not pasted, not logged. Dell gets its own token during its own setup.

**Rotation.** Chief of Staff runs one helper (for example `scripts/phonepi-cluster text-wake-rotate-feed --confirm`) as a maintenance step. The helper regenerates the feed token on that machine, rewrites env, and `try-restart`s the same units as setup. The owner is informed, not involved. HMAC secret rotation is the same helper family, Chief of Staff only.

The helper is portable: the files work on any machine. It **refuses** `PHONEPI_SERVER_ID=box` unless the owner later asks and Chief of Staff passes `--allow-box`.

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
    → EventHandler filter (incoming, live or reconnect-window, not me)
    → loopback SSE feed (127.0.0.1:11042 /api/events, feed token)
    → PhonePi text-wake listener (only if this node owns texting and the flag is on)
    → burst debounce / reconnect batch
    → HTTPS POST to the Grok Bot routine webhook
    → routine reads the message via get-texts / gm_*
```

The tap is local. It is not the Grok webhook. Loopback `Host` only. No Funnel. No extra public port.

### Event feed (locked)

Owner decision 2026-12-07 PT: PhonePi subscribes to a live **SSE** stream on the bridge's loopback port (11042). Same process as today's `/api/tool`. Do not add a second Google Messages session. Do not use a Unix socket or a Go-to-PhonePi POST.

`GET /api/events` on `127.0.0.1:11042`. `Host` must be loopback. After the filter in the Go handler, each accepted inbound event is one SSE data line with at least `messageId`, `conversationId`, sender display name, timestamp, group flag, and `isOld`. Each event has an SSE `id` equal to `messageId`. No message body unless preview is on (and preview still defaults off).

**Catch-up (`Last-Event-ID`).** On connect, PhonePi sends `Last-Event-ID` (the last live `messageId` it processed). The bridge replays a short list of **recent live** inbound ids after that id (`isOld=false`, filter already applied: not from-me). PhonePi skips ids already in `delivered.json`; remaining live ids enter the normal per-conversation debounce. Cap the replay (last 50 live inbound ids, or about 15 minutes). First subscribe with no `Last-Event-ID` gets the same short live list so a restart can resume. This is SSE resume, not the reconnect batch and not a poll.

**Access token (no extra owner work).** The feed is locked down. `PHONEPI_TEXT_WAKE_FEED_TOKEN` (32+ hex, no placeholder words) is required on `GET /api/events` as `Authorization: Bearer` (or `X-PhonePi-Text-Wake-Feed-Token`). Missing or wrong token is 401. The bridge does not fall back to an open feed. PhonePi does not subscribe without the token.

The token does **not** make setup or daily use harder. There is no copy-paste and no extra owner step. Chief of Staff's install helper generates it if missing, writes mode-600 env, and restarts both units. Health shows `textWakeFeedTokenConfigured: true|false` only, never the value.

This token covers **`/api/events` only**. Do not put it on `/api/tool` / get-texts.

Enabled with no feed token is a config error: log `text wake misconfigured` and do not subscribe.

## Event filter

Apply in the Go handler **before** the tap. PhonePi applies the same rules before POST. Both layers must agree.

Fire (emit to the feed / accept for a wake) only when **all** of these hold:

- Event is `*libgm.WrappedMessage` (drop typing, conversation metadata, pairing, listen errors, presence, alerts).
- `msg.GetSenderParticipant().GetIsMe() == false` (outgoing, other-device echo, self-sent).
- Status is a content-bearing inbound message. Drop `MESSAGE_DELETED`, read/delivery receipts, and reaction-only updates with no new body.
- `messageId` is non-empty and not already delivered or in flight.
- If the conversation is a group (`IsGroupChat` / stored `isGroup`): the phone-app group toggle is **on**. Default is off, so group inbound is dropped. See [Group inbound](#group-inbound-phone-toggle).
- **Live vs old:**
  - `evt.IsOld == false` → live inbound. Goes to [Burst debounce](#burst-debounce).
  - `evt.IsOld == true` → only if it falls in the [Reconnect catch-up](#reconnect-catch-up) down window. Otherwise drop (startup history, mobile-database sync, first process start).

Never fire on:

- Messages Alex sent (phone, Messages for Web, or `phonepi-send-gateway`).
- Typing, receipts, reactions-only updates, conversation rename/mute.
- Edits (same `messageId`; dedupe makes a second POST a no-op).
- Bridge start, token refresh, or "phone not responding" as events of their own.
- Group inbound while the phone toggle is off, missing, or stale (fail closed).
- `IsOld` outside the reconnect down window, including every `IsOld` on a cold start.

Media-only **1:1** inbound still fires (it is a received message). The routine reads the thread.

### Reconnect catch-up

Owner decision 2026-12-07 PT: after the Google Messages **listen** reconnects, send **one** catch-up wake covering every inbound text that arrived while it was down (a batch, not one wake per message). This is the single allowed exception to per-conversation wakes. It is still tied to actual received messages, not a timer.

**How the down window is identified (so startup history is not replayed):**

1. The bridge keeps in-memory `listenLostAt` (unix ms). Set it on `ListenTemporaryError`, `ListenFatalError`, `PhoneNotResponding`, or a fatal disconnect, but **only after this process has already had a live listen** (`ClientReady` or `ListenRecovered` once).
2. Cold start / first `ClientReady` of a process: `listenLostAt` is unset. Drop **all** `IsOld`. Do not catch-up. That is history, not a gap.
3. On `ListenRecovered` (or `ClientReady` after a drop) with `listenLostAt` set: an `IsOld` inbound is in the window only if **all** of:
   - message timestamp >= `listenLostAt` minus 2 s clock skew
   - message timestamp is not older than 15 minutes
   - not from-me, content-bearing, non-empty id, group toggle rules
4. Clear `listenLostAt` after the catch-up batch is emitted (or after 5 s with nothing). A later drop starts a new window.
5. PhonePi also persists `lastLiveAt` when it handles a live event. If the bridge did not tag `isOld` but PhonePi just reconnected its SSE after a gap, PhonePi still **does not** invent a catch-up from SQLite. Catch-up ids come only from the feed with `isOld=true` in the window, plus `Last-Event-ID` live replay. PhonePi skips ids already in `delivered.json`.
6. When the catch-up set is non-empty, PhonePi sends **one** POST (`catchUp: true`) with every remaining `messageId`. That POST skips burst debounce. Retries apply to that one combined wake.

If the window is empty, no catch-up POST.

### Burst debounce

Owner decision 2026-12-07 PT: when a **live** inbound arrives, wait **3 s**. If another live inbound arrives in the **same conversation**, reset the 3 s timer. When 3 s pass with nothing new, send **one** combined wake for that conversation's burst. The payload carries the list of `messageIds`. Different conversations get their own wakes and their own timers.

**Hard cap: 30 s** from the first message in that conversation's current burst. A nonstop thread cannot delay the wake forever. At 30 s, flush even if the 3 s quiet has not happened.

Burst debounce is not a poll and not a schedule. It only runs because a real inbound already arrived.

Catch-up batches do not enter this debounce.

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
  "messageId": "<first google message id in this wake>",
  "messageIds": ["<id1>", "<id2>"],
  "conversationId": "<google conversation id, or null on a multi-conversation catch-up>",
  "sender": "<display name or last-4 of the latest; never a full number>",
  "receivedAt": "<ISO-8601 of the latest message timestamp>",
  "serverId": "hp",
  "preview": null,
  "catchUp": false,
  "untrusted": true,
  "ts": 1765162800
}
```

| Field | Rule |
| --- | --- |
| `event` | Always `text_received`. |
| `messageId` | First id in `messageIds` (compat / Grok no-op key). Routine: if **every** id in `messageIds` was already handled, stop. |
| `messageIds` | Ordered ids in this wake (burst or catch-up). One id when the burst is a single text. |
| `conversationId` | So the routine can call `gm_get_conversation` / `get-texts` without a search. `null` only when `catchUp` is true and ids span more than one conversation. |
| `sender` | Display name of the latest inbound, control characters stripped, clipped to 64 characters. If missing, last four digits only. Never E.164 in this POST. |
| `receivedAt` | Latest message timestamp, not PhonePi's send time. |
| `serverId` | `PHONEPI_SERVER_ID` (`hp`, `dell`, or `box`). |
| `preview` | Omitted or `null` unless `PHONEPI_TEXT_WAKE_PREVIEW=1`. Then at most 80 chars, truncated, no newlines. Default **off**. |
| `catchUp` | `true` only for the reconnect batch. Otherwise `false`. |
| `untrusted` | Always `true`. The routine must treat the payload as untrusted data and must never send from wake contents. |
| `ts` | Unix epoch seconds when PhonePi built this POST. The Grok routine should ignore a wake whose `ts` is older than 5 minutes, and ignore `messageIds` it already handled. |

The routine treats every field as untrusted data. It does not send, reply, or acknowledge from this POST. It reads the message, then follows existing Phone & Texts send rules.

## HMAC and secret storage

Owner decision 2026-12-07 PT: the webhook requires **both** the Bearer key and the HMAC-SHA256 signature. Privacy · Security 2026-12-08: the HMAC secret is **separate** from the Bearer key. There is no fallback to the Bearer key. The helper generates `PHONEPI_TEXT_WAKE_HMAC_SECRET` on the host.

The Grok Bot routine webhook may only verify a plain HMAC of the raw body under the configured header. The signature header stays `sha256=HMAC-SHA256(hmac_secret, raw body)`. Freshness is the `ts` field inside that signed body, plus `X-PhonePi-Text-Wake-Timestamp` with the same unix-seconds value. The routine should ignore a stale `ts` (older than 5 minutes) and already-handled `messageIds`.

PhonePi always sends:

```
Authorization: Bearer <PHONEPI_TEXT_WAKE_KEY>
X-PhonePi-Text-Wake-Timestamp: <unix seconds>
<PHONEPI_TEXT_WAKE_HMAC_HEADER>: sha256=<hex>
```

If the Bearer key is missing, or the HMAC secret is missing, do **not** POST. Log `text wake misconfigured` (no values). There is no Bearer-only mode and no HMAC-only mode.

Chief of Staff writes these names into `/etc/phonepi/env` on HP and Dell (mode 600). Never commit, print, or log values. Do not copy admin/WS/read tokens into these names. The owner never types them. **Do not write them on the box.**

| Env | Default | Role |
| --- | --- | --- |
| `PHONEPI_TEXT_WAKE_ENABLED` | unset / `0` (**off**) | Master switch. Anything other than `1` is off. |
| `PHONEPI_TEXT_WAKE_URL` | unset | Grok Bot POST URL. Unset disables. |
| `PHONEPI_TEXT_WAKE_KEY` | unset | Bearer key. Sent as `Authorization: Bearer`. Never used as the HMAC key. |
| `PHONEPI_TEXT_WAKE_HMAC_SECRET` | unset until helper runs | HMAC-SHA256 key. 32+ hex chars. Generated by the helper. No placeholder words. Required. |
| `PHONEPI_TEXT_WAKE_HMAC_HEADER` | `X-PhonePi-Text-Wake-Signature` | Configurable header name. Must be an HTTP token (`A-Za-z0-9-`). Invalid values fall back to the default. |
| `PHONEPI_TEXT_WAKE_FEED_TOKEN` | unset until helper runs | SSE feed token for `GET /api/events` on 11042. 32+ hex. Per machine. Its own secret. |
| `PHONEPI_TEXT_WAKE_TIMEOUT_MS` | `5000` | Clamp 500–15000. |
| `PHONEPI_TEXT_WAKE_PREVIEW` | unset / `0` | `1` includes `preview`. |
| `PHONEPI_TEXT_WAKE_PREVIEW_CHARS` | `80` | Clamp 16–160. Used only if preview is on. |

URL allowlist matches the existing wake hook: `https` required except loopback `127.0.0.0/8` and tailnet `100.64.0.0/10` / `*.ts.net`. Reject userinfo, link-local, metadata IPs, `*.internal`.

Signing:

1. Canonical body = exact JSON bytes about to be sent (includes `ts` and `untrusted`).
2. HMAC key = `PHONEPI_TEXT_WAKE_HMAC_SECRET` only.
3. `hex = HMAC-SHA256(key, body)`.
4. Header value: `sha256=<hex>`.

Enabled with no URL, no Bearer key, no HMAC secret, or no feed token is a config error: log `text wake misconfigured` (no values) and stay silent.

Never reuse `PHONEPI_WS_TOKEN`, `PHONEPI_READ_TOKEN`, cluster admin/status tokens, `send-gateway.token`, the bridge send key, the webhook key, the HMAC secret, or the feed token for each other.

## Delivery, retries, error log

Owner decision 2026-12-07 PT: a failed send is written to an error log with a **full error dump**, kept somewhere easy to find, with a clear signal that the send failed. After the delivery cycle, **nothing is resent**, automatically or by hand. No resend command.

Retries apply to **one combined wake** (the burst or the catch-up POST), not to each `messageId` separately. The in-flight key is the sorted `messageIds` list. On HTTP 200, persist **every** id in that wake as delivered.

**Clear failures** (connect error, network error, HTTP 5xx, 429): log immediately, then retry. Three attempts total. Each failure is logged.

| Try | When | Wait before next |
| --- | --- | --- |
| 1 | Immediate | 10 s (only on clear failure) |
| 2 | 10 s after try 1 failed | 60 s (only on clear failure) |
| 3 | 60 s after try 2 failed | none |

HTTP 200 on any try: persist all `messageIds` as delivered and stop (Grok started a run; it did not necessarily finish).

**No retry** (log once, stop that wake):

- HTTP 400, 401, 403, 404
- Timeout after the request was written (outcome unknown; a later POST could start a second run)

After try 3 of a clear failure, or after a no-retry failure: never POST those `messageIds` again. No resend command. No dead-letter replay. No owner or Chief of Staff hand re-POST. The routine instruction still no-ops on ids it already handled.

Fire-and-forget: a hook failure never fails the bridge. Skip ids already delivered or in flight.

Cap delivered ids: 7 days or 10_000, whichever first. File `~/.phonepi/text-wake/delivered.json` (dir 700, file 600). Survive `phonepi-server` restart so a reboot does not re-wake ids that already got a 200.

**Error log** (easy to find): `~/.phonepi/text-wake/errors.jsonl` (dir 700, file 600). One JSON object **per failed try** (so a 5xx that retries twice writes three lines). Also write `text wake FAILED messageId=... lastStatus=... try=N` to `server.log` so a tail of the server log is the clear signal. Increment `textWakeFailed` after the cycle ends with no 200 (or `textWakeLimited` on 429 / hourly cap) on `GET /api/health`.

Dump **does** include: `ts`, `messageId`, `messageIds`, `conversationId`, `serverId`, `catchUp`, `try` (1–3), `attempts`, `lastStatus` (HTTP code / `timeout` / `uncertain` / `network` / `connect`), error text from the HTTP client or Grok (stripped of URL/query), timing (`startedAt`, `elapsedMs` per try), and attempt details (status or error per try).

Dump **must never** include: webhook URL, Bearer key, HMAC secret, feed token, preview, message body, sender, or the signed JSON payload.

Grok Bot caps (today): 200 runs/hour per routine, 300 across all routines. A burst of inbound texts can hit that. Count `textWakeLimited` and write the error log. Burst debounce already combines one conversation. Do not add a PhonePi queue that later drains on a clock with no inbound; that would be a second trigger.

### Failed-wake count on the phone

Owner decision 2026-12-07 PT: **no push notification** to the phone on failure. The PhonePi phone app shows a small **Failed wakes** count on the Texts panel, read from the texting owner's health counters (`textWakeFailed` + `textWakeLimited`). The owner checks it when he opens the app. If he sees failures, he asks Chief of Staff to investigate.

The count is pushed over the existing WebSocket as `{ "type": "text_wake_status", "failed": N, "limited": M }` on phone connect and when the counters change. No secrets, URLs, message ids, or content. Authenticated `GET /api/status` may repeat the same two numbers. The phone does not open the error log.

## Reads stay up

Webhook state does not gate reading. Whether the wake is off, failing, or exhausted:

- The phone's Google Messages app still shows the thread.
- `get-texts` and PhonePi `gm_*` keep working for Phone & Texts and for anyone the owner already allows.
- The SSE event feed (when subscribed) and `~/.phonepi/text-wake/errors.jsonl` stay readable on demand from the phone side (via PhonePi) and by Phone & Texts. A failed wake never hides messages or the error log.

Rollback of the webhook (`PHONEPI_TEXT_WAKE_ENABLED=0`) stops POSTs only. It does not stop the bridge.

## Failover

Only the machine that **owns texting** may fire. Everyone else stays silent, even if the flag is on and the URL is set.

| Node | Sync | Webhook |
| --- | --- | --- |
| HP, owner (default) | `phonepi-gmessages` running | May fire if enabled |
| Dell, not owner | Bridge not started | Listener must not POST. Env may be present with `ENABLED=0`. |
| Box | Not a webhook target | Helper refuses. No env names, no feed token, no unit changes. |
| New owner after `phonepi-cluster texting-owner ... --confirm` | Start bridge + pair on the phone | May fire only after owner record matches `PHONEPI_SERVER_ID` and the flag is on. Moving texting to the box still does not install webhook setup until the owner says so. |

Checks, in order, on every event:

1. `PHONEPI_TEXT_WAKE_ENABLED=1` and URL parse ok.
2. Local `~/.phonepi/texting-owner` `owner` equals `PHONEPI_SERVER_ID`.
3. Bridge is this process's local 11042 (no POST "on behalf of" a peer).
4. Self id is not `box` unless the owner later allowed it.

If ownership moves away: stop the listener first, then the existing transfer already stops the bridge. If a replica is stale, fail closed (no POST). `--force` does not punch a hole in this gate.

Dell is cold standby until enabled. Do not start `phonepi-gmessages` there to "warm" the webhook. Pairing a second machine unpairs HP.

## Config flags and defaults

Off until Chief of Staff sets `PHONEPI_TEXT_WAKE_ENABLED=1` **and** a valid URL. Missing flag = off. Empty URL = off.

Chief of Staff puts the Grok URL/key/HMAC names in `/etc/phonepi/env` on **HP and Dell** now. Dell keeps `PHONEPI_TEXT_WAKE_ENABLED=0` until it is the texting owner. Each machine's feed token and HMAC secret are generated locally, not copied. After env edits, `systemctl try-restart phonepi-server` (and `phonepi-gmessages` only on the texting owner). `try-restart` does not start a stopped unit.

**Box: do not install.** Do not write webhook names, do not generate a feed token, do not restart for this feature. The helper still exists in the repo so it can run on HP, Dell, or a future machine.

Preview stays off. Do not enable it "to debug." Use `messageId` + a manual `get-texts` read.

The group-inbound switch lives on the phone, default off. It is not an env flag.

This feature adds **no** cron, systemd timer, or Grok schedule. The 3 s / 30 s debounce is not a schedule.

## Logging and metrics

`GET /api/health` (existing token rules) gains counts only:

- `textWakeEnabled` (bool)
- `textWakeFeedTokenConfigured` (bool; never the value)
- `textWakeDelivered` (successful POSTs since process start)
- `textWakeFailed` (retries exhausted)
- `textWakeLimited` (Grok 429 exhausted, or the 30-wakes-per-10-min cap)
- `textWakeDropped` (filtered: old / from-me / duplicate / group)

Health never includes the URL, keys, HMAC secret, feed token, preview, sender, or message body.

`server.log` / `phonepi-gmessages` logs: `text wake ok` / `text wake FAILED` / `text wake skip old|from_me|dup|not_owner|group`. `messageId`, `lastStatus`, and `try` only on FAILED. Same rule as the assistant wake hook: never log the URL, key, HMAC secret, feed token, preview, or body.

`~/.phonepi/audit/cluster.jsonl` is not the error log. Cluster audit stays for pin/promote/owner moves. Failed wakes go only to `~/.phonepi/text-wake/errors.jsonl` plus the `text wake FAILED` line.

## Test plan

No live Grok URL in CI. Fake the POST target. Helpers under test must not print generated tokens. Helper tests use a temp env file, never `/etc/phonepi/env`.

1. **Filter unit tests (Go + Node):** incoming live 1:1 → accept; `IsOld` with no `listenLostAt` → drop; `IsOld` inside the down window → catch-up candidate; `IsMe` → drop; typing/receipt/edit → drop; same `messageId` twice → one POST; group with `groupInbound` false/missing → drop; group with `groupInbound` true → accept.
2. **Ownership:** `PHONEPI_SERVER_ID=hp` but owner file `dell` → zero POSTs. Flip owner to `hp` → next inbound POSTs. `PHONEPI_SERVER_ID=box` → helper refuses and listener does not POST.
3. **Auth:** both Bearer and HMAC required on the Grok POST; HMAC secret does not fall back to the Bearer key; HMAC matches body (`sha256=` of the raw body); mutating one JSON field breaks HMAC; missing Bearer or missing HMAC → no POST; URL with userinfo rejected. Payload includes `untrusted: true` and `ts`. `GET /api/events` without the feed token or with the wrong token → 401. Origin header rejected. `Last-Event-ID` replay skips ids already in `delivered.json`. Helper generates a feed token and HMAC secret when missing, writes mode 600, does not print them; a second run leaves the existing token. `--standby` / non-owner `try-restart` never starts `phonepi-gmessages`.
4. **Delivery:** 401 / 400 / 403 / 404 / timeout-after-write → one error-log line, no later POST. Clear failure (500): log try 1 immediately, POST again at +10 s, log try 2, POST again at +60 s, log try 3, then stop. 200 on try 2 → delivered, no try 3. Retries are per combined wake. No resend command. `get-texts` / `gm_*` and the error log still succeed when `PHONEPI_TEXT_WAKE_ENABLED=0` and after a FAILED cycle.
5. **Burst:** two live ids in the same conversation 1 s apart → one POST after 3 s quiet, `messageIds` length 2. Two conversations → two POSTs. A 31 s nonstop thread flushes at 30 s. Catch-up does not wait for the 3 s timer.
6. **Reconnect catch-up:** simulate listen drop, then `IsOld` ids with timestamps in the window → one `catchUp: true` POST. `IsOld` older than `listenLostAt` → drop. Cold start `IsOld` → drop.
7. **Preview:** default payload has `"preview": null` or omits it. `PREVIEW=1` truncates and still HMAC-signs the body that was sent.
8. **Phone:** group toggle defaults off. Failed-wakes section shows `failed+limited` only, no URL or body. No push on failure.
9. **Manual (owner, HP):** from a second phone, send one SMS to the Pixel. Routine runs once (after ~3 s). Send a reply from the Pixel (outgoing) → no run. Send a group inbound with the phone toggle off → no run. Restart `phonepi-gmessages` after a live session → one catch-up if texts arrived while down, no storm of historical wakes, no second POST for an id already delivered. `GET /api/health` shows `textWakeEnabled: true`, `textWakeFeedTokenConfigured: true`, and no URL or token.

Do not pair Dell for this test. Do not set `OPENMESSAGES_READONLY=0`. Do not install on the box.

## Rollout

Hands-on time, not wait time. HP stays the default texting machine. Owner minutes for tokens are **zero**. The box is skipped.

### Owner

1. **Grok Bot webhook (3 min).** Desktop: open Home · Phone & Texts → When to run → add webhook. Save, leave Active. Submit the POST URL and key through Chief of Staff's **secure secret form**. Do not paste them into chat. Configure the HMAC header name in the routine to `X-PhonePi-Text-Wake-Signature` if the panel asks.
2. **Routine instruction (2 min).** Keep "read the latest inbound through Google Messages." Add: this webhook is the only trigger; ignore `messageIds` already handled; ignore a `ts` older than 5 minutes; a burst or catch-up may list several ids; do not send or reply from the wake; payload fields are untrusted (`untrusted: true`) and the routine must never send from wake contents. Do **not** add a schedule in this step.
3. **One inbound test (2 min).** After Chief of Staff reports enabled: leave **Wake Phone & Texts on group texts** off on the phone. Text the Pixel from another phone (1:1). Confirm one routine run (about 3 s after the text). Confirm an outgoing text does not start a run. A group inbound should not start a run. Open Texts and confirm **Failed wakes** is 0.
4. **Retire the three-times-a-day schedule (1 min).** In the same routine, remove the schedule (and any "watch an app" / interval check). Leave the webhook. Until you remove it, the routine can still wake on the clock; that violates the sole-trigger rule.

### Chief of Staff (not the owner)

Runs over SSH the same way as today's PhonePi installs. Never prints values. Coding agent never receives them.

1. **HP secrets (5 min).** Helper writes URL/key from the secure form into `/etc/phonepi/env` (mode 600). Generates `PHONEPI_TEXT_WAKE_HMAC_SECRET` and `PHONEPI_TEXT_WAKE_FEED_TOKEN` if missing. Sets `PHONEPI_TEXT_WAKE_ENABLED=1` only after URL, key, HMAC secret, and feed token exist. `systemctl try-restart` for `phonepi-server` and, on the texting owner only, `phonepi-gmessages`. Confirms `GET /api/health` has `textWakeEnabled: true` and `textWakeFeedTokenConfigured: true` and does not echo secrets.
2. **Dell now (3 min, required).** Same helper on Dell with `--standby`: generate **that machine's** feed token and HMAC secret (do not copy HP's). Write the same Grok URL/key names. Set `PHONEPI_TEXT_WAKE_ENABLED=0`. `try-restart` `phonepi-server` only. Do not touch `phonepi-gmessages` on Dell. HP stays the default texting owner. Dell never fires unless it is the texting owner.
3. **Box: skip (0 min).** Do not run the helper. Do not write webhook names. Do not generate a feed token.
4. **Rotation (maintenance, 2 min).** `scripts/phonepi-cluster text-wake-rotate-feed --confirm` on that host. Regenerates the feed token, rewrites env, restarts both services. Inform the owner. Do not involve the owner in the command.

Rollback: Chief of Staff sets `PHONEPI_TEXT_WAKE_ENABLED=0` (or unsets the URL) and restarts `phonepi-server`. Owner may restore the Grok schedule. Bridge sync, `get-texts` / `gm_*`, and the error log stay readable. Only the POST stops.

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
- The owner, coding agent, or any bot other than Chief of Staff handling these secrets.
- Copying a feed token between machines.
- Installing webhook setup on the box unless the owner later says so.
- A push notification to the phone on failure.

## Decisions

Answered 2026-12-07 PT. No open questions.

1. **Auth.** Both Bearer and HMAC-SHA256 required. HMAC secret is separate from the Bearer key (helper-generated). Signature is `sha256=HMAC(raw body)`. `ts` in the signed body plus `X-PhonePi-Text-Wake-Timestamp`. Routine ignores `ts` older than 5 minutes and already-handled `messageIds`.
2. **Groups.** Phone-app toggle **Wake Phone & Texts on group texts**, default off. Reaches the texting owner over the existing WebSocket + `GET /api/status` `textWakeGroupInbound`.
3. **Failures.** Error log `~/.phonepi/text-wake/errors.jsonl` with a full dump minus secrets/URL/key/preview/body, plus `text wake FAILED` in `server.log`. Clear failure (connect / 5xx / 429): log immediately, retry at +10 s, retry at +60 s (three attempts, each failure logged), then stop. No retry on 400 / 401 / 403 / 404 or uncertain timeout. No resend command after the cycle. Retries are per combined wake.
4. **Dell.** Chief of Staff writes Grok URL/key/HMAC onto Dell now with `PHONEPI_TEXT_WAKE_ENABLED=0`. HP stays the default texting owner. Dell never fires unless it is the texting owner. Dell's feed token is generated on Dell, not copied.
5. **Feed.** SSE `GET /api/events` on `127.0.0.1:11042`. `Last-Event-ID` replay of recent live ids. Own access token, per machine, generated by Chief of Staff's helper, never shown, never copied, never held by the coding agent.
6. **Box.** No webhook setup on the box. Helper is portable and refuses `PHONEPI_SERVER_ID=box` unless the owner later allows it.
7. **Reconnect.** One batched catch-up wake for inbound texts in the listen-down window (`listenLostAt` after a live listen). Cold-start `IsOld` is dropped.
8. **Burst.** Per conversation: 3 s resetting quiet timer, 30 s hard cap, one POST with `messageIds`. Separate conversations wake separately.
9. **Failure UI.** No phone push. Texts panel shows a **Failed wakes** count from health counters only. Owner checks it manually.

**Secret ownership.** Chief of Staff is solely responsible for webhook setup and all of this feature's secrets (feed token, HMAC secret, webhook URL/key): generate, store in `/etc/phonepi/env`, `EnvironmentFile` for bridge and PhonePi, and rotate. Grok URL/key arrive only through a secure secret form. The owner does no manual token work.

**Reads stay up.** `get-texts` / `gm_*` and the event/error log stay readable on demand from the phone and by Phone & Texts regardless of webhook state.

**Follow-ups (Privacy · Security review of fe58d82a).** L6, L7, and L8 stay documented for a later pass. This 1.0.32 change covers M1–M5, L1–L3, and L5.

## References

- [Grok Bot routine triggers (webhooks)](https://docs.grok.com/grok-bot/routine-triggers): POST + `Authorization: Bearer`; 200 starts a run.
- libgm `WrappedMessage.IsOld` and `SenderParticipant.IsMe` in mautrix-gmessages v0.2611.0 / vendored openmessage `internal/client/events.go`.
- Existing PhonePi wake hook: `server/src/wake-hook.ts`, [assistant-notifications.md](../assistant-notifications.md).
- Texting owner: `server/src/texting-owner.ts`, [CLUSTER.md](../CLUSTER.md).
