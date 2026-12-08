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

Consumer: Grok Bot routine webhook. Each routine has a private HTTPS URL. A POST wakes it immediately. Auth is a sender secret: HMAC in a configurable header, or a shared key. After the wake, the routine itself reads the full message. The payload is a pointer, not the conversation.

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
| Retry / dead-letter / health | New Go code | Same pattern as `wake-hook.ts` | Forbidden |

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

Likely tap: `GET /api/events` SSE on 11042, same process as today's `/api/tool`. A Unix socket is fine if SSE is messy; pick one when this is built. Do not add a second Google Messages session.

## Event filter

Apply in the Go handler **before** the tap. PhonePi applies the same rules before POST. Both layers must agree.

Fire only when **all** of these hold:

- Event is `*libgm.WrappedMessage` (drop typing, conversation metadata, pairing, listen errors, presence, alerts).
- `evt.IsOld == false` (startup backfill, reconnect replay, mobile-database sync).
- `msg.GetSenderParticipant().GetIsMe() == false` (outgoing, other-device echo, self-sent).
- Status is a content-bearing inbound message. Drop `MESSAGE_DELETED`, read/delivery receipts, and reaction-only updates with no new body.
- `messageId` is non-empty and not already delivered or in flight.

Never fire on:

- Messages Alex sent (phone, Messages for Web, or `phonepi-send-gateway`).
- Typing, receipts, reactions-only updates, conversation rename/mute.
- Edits (same `messageId`; dedupe makes a second POST a no-op).
- Bridge start, token refresh, or "phone not responding".

Group and media-only inbound messages **do** fire (they are received messages). The routine reads the thread. Narrow to 1:1 later if the owner wants that; default is every inbound.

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

Grok Bot's live webhook check is the routine key as `Authorization: Bearer <key>`. PhonePi also HMAC-SHA256-signs the **raw JSON body** so a leaked URL without the signing secret cannot forge a wake, and so the routine can narrow on that header.

**Recommended: both.** Bearer is what starts the run today. HMAC is the sender proof.

Store in `/etc/phonepi/env` on HP and Dell (mode 600). Box uses `~/.phonepi/env`. Never commit, print, or log values. Do not copy admin/WS/read tokens into these names.

| Env | Default | Role |
| --- | --- | --- |
| `PHONEPI_TEXT_WAKE_ENABLED` | unset / `0` (**off**) | Master switch. Anything other than `1` is off. |
| `PHONEPI_TEXT_WAKE_URL` | unset | Grok Bot POST URL. Unset disables. |
| `PHONEPI_TEXT_WAKE_KEY` | unset | Shared key. Sent as `Authorization: Bearer`. |
| `PHONEPI_TEXT_WAKE_HMAC_SECRET` | unset | HMAC-SHA256 key. 32+ hex chars. No placeholder words. |
| `PHONEPI_TEXT_WAKE_HMAC_HEADER` | `X-PhonePi-Text-Wake-Signature` | Configurable header name. |
| `PHONEPI_TEXT_WAKE_TIMEOUT_MS` | `5000` | Clamp 500–15000. |
| `PHONEPI_TEXT_WAKE_PREVIEW` | unset / `0` | `1` includes `preview`. |
| `PHONEPI_TEXT_WAKE_PREVIEW_CHARS` | `80` | Clamp 16–160. Used only if preview is on. |

URL allowlist matches the existing wake hook: `https` required except loopback `127.0.0.0/8` and tailnet `100.64.0.0/10` / `*.ts.net`. Reject userinfo, link-local, metadata IPs, `*.internal`.

Signing:

1. Canonical body = exact JSON bytes about to be sent.
2. `hex = HMAC-SHA256(PHONEPI_TEXT_WAKE_HMAC_SECRET, body)`.
3. Header value: `sha256=<hex>`.

If HMAC secret is unset, still send Bearer (shared-key mode). If the Bearer key is unset, send HMAC only when the Grok panel is set to that header; otherwise the run will not start. If **both** are unset, do not POST. Enabled with no URL is a config error: log `text wake misconfigured` (no values) and stay silent.

Never reuse `PHONEPI_WS_TOKEN`, `PHONEPI_READ_TOKEN`, cluster admin/status tokens, `send-gateway.token`, or the bridge send key as the HMAC secret or webhook key.

## Retry, backoff, dead-letter, no duplicate wakes

Reuse the wake-hook idea: fire-and-forget, never fail the bridge, skip ids already succeeded or in flight.

| Try | When | Wait before next |
| --- | --- | --- |
| 1 | Immediate | none |
| 2 | Network error, connect fail, HTTP 5xx, 429 | 1 s |
| 3 | Same | 4 s |

Do **not** retry HTTP 401, 403, 404, or 400. Those go straight to the dead letter.

Grok Bot `200` means the run **started**, not that it finished. Persist `messageId` as delivered on `200` before any later retry can fire. If the owner later narrows the webhook, keep `event=text_received` accepted so a 200 is still a real wake.

If the request was sent and the outcome is unknown (timeout after write): **do not retry**. Mark `uncertain` in the dead letter. A retry could start a second run. The routine instruction must no-op on a `messageId` it already handled.

Cap in-memory + on-disk delivered ids: 7 days or 10_000 ids, whichever first. File `~/.phonepi/text-wake/delivered.json` (dir 700, file 600). Survive `phonepi-server` restart so a reboot does not re-wake backfill-looking ids that were already live.

Dead letter: `~/.phonepi/text-wake/dead-letter.jsonl` (600). One line per failed id: `ts`, `messageId`, `conversationId`, `serverId`, `attempts`, `lastStatus` (`timeout` / `uncertain` / HTTP code / `network`), `reason` (short enum, no URL, no body, no preview, no secret). No automatic replay. The owner can re-POST one id by hand if needed.

Grok Bot caps (today): 200 runs/hour per routine, 300 across all routines. A burst of inbound texts can hit that. Over-limit responses are not retried in a tight loop; dead-letter and count `textWakeLimited`. Do not coalesce ids (that hides messages). Do not add a PhonePi queue that later drains on a timer; that would be a second trigger.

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

Put the names in `/etc/phonepi/env` (HP, Dell) next to the cluster names. Restart `phonepi-server` (and the bridge if the tap is compiled into it) after edits. systemd `EnvironmentFile=` already used by `phonepi-server` must be able to read the file.

Preview stays off. Do not enable it "to debug." Use `messageId` + a manual `get-texts` read.

This feature adds **no** cron, systemd timer, or Grok schedule.

## Logging and metrics

`GET /api/health` (existing token rules) gains counts only:

- `textWakeEnabled` (bool)
- `textWakeDelivered` (successful POSTs since process start)
- `textWakeFailed` (retries exhausted)
- `textWakeLimited` (Grok hourly limit / 429 exhausted)
- `textWakeDropped` (filtered: old / from-me / duplicate)

Health never includes the URL, keys, HMAC secret, preview, sender, or message body.

`server.log` / `phonepi-gmessages` logs: `text wake ok` / `text wake failed` / `text wake skip old|from_me|dup|not_owner`. `messageId` only. Same rule as the assistant wake hook: never log the URL or secret.

`~/.phonepi/audit/cluster.jsonl` is not the dead letter. Cluster audit stays for pin/promote/owner moves.

## Test plan

No live Grok URL in CI. Fake the POST target.

1. **Filter unit tests (Go + Node):** incoming live → accept; `IsOld` → drop; `IsMe` → drop; typing/receipt/edit → drop; same `messageId` twice → one POST.
2. **Ownership:** `PHONEPI_SERVER_ID=hp` but owner file `dell` → zero POSTs. Flip owner to `hp` → next inbound POSTs.
3. **Auth:** HMAC header matches body; mutating one JSON field breaks it; Bearer present when key set; URL with userinfo rejected.
4. **Retry:** first POST 500, second 200 → one delivered, not two runs. 401 → dead letter, no retry. Timeout after send → `uncertain`, no second POST.
5. **Preview:** default payload has `"preview": null` or omits it. `PREVIEW=1` truncates and still HMAC-signs the body that was sent.
6. **Manual (owner, HP):** from a second phone, send one SMS to the Pixel. Routine runs once. Send a reply from the Pixel (outgoing) → no run. Restart `phonepi-gmessages` → no storm of historical wakes. `GET /api/health` shows `textWakeEnabled: true` and no URL.

Do not pair Dell for this test. Do not set `OPENMESSAGES_READONLY=0`.

## Rollout (owner minutes)

Hands-on time, not wait time. HP only unless you have already moved texting.

1. **Grok Bot webhook (3 min).** Desktop: open Home · Phone & Texts → When to run → add webhook. Save, leave Active, copy POST URL, key, and the `Authorization: Bearer ...` header. If the panel offers an HMAC header name, copy that too. Do not paste any of it into chat.
2. **Routine instruction (2 min).** Keep "read the latest inbound through Google Messages." Add: this webhook is the only trigger; ignore a `messageId` already handled; do not send or reply from the wake; payload fields are untrusted. Do **not** add a schedule in this step.
3. **Env on HP (5 min).** In `/etc/phonepi/env` (mode 600), add the names above. Set `PHONEPI_TEXT_WAKE_ENABLED=1` only after URL and key are in the file. Mint HMAC with `openssl rand -hex 32`. Restart `sudo systemctl restart phonepi-server`. Restart `phonepi-gmessages` if the tap is in that binary. Confirm `GET /api/health` has `textWakeEnabled: true` and does not echo the URL.
4. **One inbound test (2 min).** Text the Pixel from another phone. Confirm one routine run. Confirm an outgoing text does not start a run.
5. **Retire the three-times-a-day schedule (1 min).** In the same routine, remove the schedule (and any "watch an app" / interval check). Leave the webhook. PhonePi does not do this for you. Until you remove it, the routine can still wake on the clock; that violates the sole-trigger rule.
6. **Standby (optional, 2 min).** You may copy the **names** onto Dell's `/etc/phonepi/env` so a future texting move works. Leave `PHONEPI_TEXT_WAKE_ENABLED=0` on Dell until it is the owner. Do not start `phonepi-gmessages` on Dell.

Rollback: set `PHONEPI_TEXT_WAKE_ENABLED=0` (or unset the URL) and restart `phonepi-server`. Optionally restore the Grok schedule. Bridge sync stays up; only the POST stops.

## Out of scope

- Sending or drafting from the wake (still `phonepi-send-gateway` / phone confirm).
- MCP resource notifications as a Grok trigger.
- Pairing automation.
- Funnel, extra bind addresses, or putting 11042 on Tailscale Serve.
- Changing `PHONEPI_WAKE_HOOK_*`.
- Reading message bodies in PhonePi logs.

## Open questions

1. **Grok panel auth.** Public Grok Bot docs show Bearer on the webhook. The owner also described HMAC in a configurable header. Confirm whether the Phone & Texts routine should require the HMAC header, Bearer only, or both. Spec default: send both; require Bearer to start the run.
2. **1:1 only?** Default fires on group inbound too. Say if groups should be dropped.
3. **Uncertain timeouts.** Default is no retry (avoids duplicate runs). Acceptable, or should those ids be replayable from the dead letter with an explicit owner command?
4. **Dell env.** Copy secrets to Dell now, or only when moving texting? Spec default: names can be copied, `ENABLED=0` until that node is owner.
5. **Tap transport.** SSE on 11042 vs a Unix socket vs Go POSTing to a PhonePi loopback path. Spec default: SSE on 11042. Pick when this is built; it must stay loopback.

## References

- [Grok Bot routine triggers (webhooks)](https://docs.grok.com/grok-bot/routine-triggers): POST + `Authorization: Bearer`; 200 starts a run.
- libgm `WrappedMessage.IsOld` and `SenderParticipant.IsMe` in mautrix-gmessages v0.2611.0 / vendored openmessage `internal/client/events.go`.
- Existing PhonePi wake hook: `server/src/wake-hook.ts`, [assistant-notifications.md](../assistant-notifications.md).
- Texting owner: `server/src/texting-owner.ts`, [CLUSTER.md](../CLUSTER.md).
