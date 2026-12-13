# Three-server PhonePi cluster (HP > Dell > box)

Server **1.0.33**. Companion **0.3.10** (versionCode **22**). Wear **0.1.1** / 2 adds PhoneWatch. Cluster behavior is unchanged. Do not deploy from this PR until the security review. This file is what to do on each machine in your own minutes. Incoming-text webhook: [specs/webhook-message-trigger.md](specs/webhook-message-trigger.md). Chief of Staff only: `phonepi-cluster text-wake-setup --confirm` on HP, `--standby` on Dell, skip the box. Never print tokens. Helper `try-restart`s units and does not start the Google Messages bridge on Dell.

One Node build, x86-64 Linux, Node 22. Install the same tree on HP, Dell mini, and the box. Do not enable Tailscale Funnel. Do not touch RustDesk.

Priority order is always **HP, then Dell, then box**. `phonepi-target` / `phonepi-cluster` accept `hp|dell|box|auto`. Google Messages pairs one computer; exactly one machine is the **texting owner**. Re-pairing on the phone is manual.

## What this build adds

- `config/cluster.json` — ordered server list (Tailscale names/IPs, HTTP ports). No secrets.
- Authenticated `GET /api/status` and `GET /api/cluster` on loopback HTTP (read, status, admin, or WS token). Header tokens only.
- `GET /phonepi/cluster-status` on the phone WebSocket HTTP port (same token as updates; Tailscale Serve, tailnet only).
- `POST /api/cluster/pin`, `/promote`, `/demote`, `/texting-owner` need `confirm: true` and `PHONEPI_CLUSTER_ADMIN_TOKEN`. The WS token can control only while the admin token is unset. Read tokens get GET only.
- Texting owner is `{owner, epoch}` in `~/.phonepi/texting-owner` (lockfile around writes). Epoch is `max(local, peers)+1`. Unreachable peers are HTTP 409 unless `--force` (then 207 if a replica push fails). Incoming epochs more than 1000 ahead of local are refused. Restore starts `get-texts.sh`, `PHONEPI_BRIDGE_START`, and the send gateway only after a cluster ownership check. The PhonePi Node watchdog is the phone WebSocket/HTTP server; it is not gated on texting ownership.
- CLI: `scripts/phonepi-cluster`, `scripts/phonepi-target pin hp|dell|box --confirm`.
- Box bot-API front: `scripts/phonepi-failover.py` (still `127.0.0.1:11043`) requires a token and a single loopback Host, then rewrites Host to `127.0.0.1:<backend httpPort>`. Snapshots omit connect timestamps. `/api/health` through the front also needs a token.
- App Connect screen lists HP, Dell, and box. Dell does not inherit the WS token from HP/box.

## Identical install (each machine)

From the repo root, as the PhonePi user:

```bash
cd server && npm ci && npm run build
install -d -m 700 "$HOME/.phonepi"
if [[ ! -f "$HOME/.phonepi/cluster.json" ]]; then
  install -m 600 ../config/cluster.json "$HOME/.phonepi/cluster.json"
fi
# HP / Dell run the system unit phonepi-server (not the user unit):
sudo systemctl restart phonepi-server
# Box (no linger): ../scripts/phonepi-watchdog.sh install && ../scripts/phonepi-watchdog.sh start
# Box bot front only: ../scripts/phonepi-failover.sh start
```

`scripts/install-phonepi-node.sh` is the same Node build. It does not copy tokens and does not start a server if the env file is missing.

`PHONEPI_SERVER_ID` is required (`hp`, `dell`, or `box`). Cluster control is disabled until it is set. Set `PHONEPI_BUILD_COMMIT` to the short git SHA you built. Optional Tailscale HTTP bind: `PHONEPI_HTTP_BIND` to that machine's `100.x` address so peers can reach GET `/api/status` only (own MagicDNS name / IP on that listener). Never add HP/Dell names to `PHONEPI_HTTP_HOSTS` on the box. Never `0.0.0.0` unless `PHONEPI_ALLOW_WIDE_BIND=1`. Never Funnel.

On box, Tailscale userspace-networking makes remoteAddress look like loopback, so GET `/api/health`'s loopback check is not a tailnet boundary. Use `/api/status` with a token. Extra Tailscale HTTP listeners serve cluster GETs only, with this machine's MagicDNS name/IP on the Host allowlist. HP/Dell poll the box on that listener; they send `Host: grokbot-box.tailcbcc46.ts.net` (or the box `100.x` if you set `tailscaleIp` in `cluster.json`). Do not widen the loopback allowlist to make that work.

## Env names the newer build needs

HP and Dell currently run an older **1.0.29** that is missing read-auth, http-guard, health, presence, usage, and wake-hook. After this upgrade the process will refuse to start open. Put these **names** in `/etc/phonepi/env` (HP, Dell) or `~/.phonepi/env` (box). Mode 600. Do not print values.

Required for the server to start:

- `PHONEPI_WS_TOKEN`

Read/auth/HTTP (new vs that old 1.0.29 copy):

- `PHONEPI_READ_TOKEN`
- `PHONEPI_READ_BOTS` or `~/.phonepi/read-bots.json`
- `PHONEPI_REQUIRE_READ_TOKEN_ALL`
- `PHONEPI_OPEN_READ_TOOLS`
- `PHONEPI_MCP_USE_ENV_READ_TOKEN`
- `PHONEPI_HTTP_PORT` (HP/Dell default 11043; box 11045)
- `PHONEPI_HTTP_HOSTS`
- `PHONEPI_HTTP_BIND`
- `PHONEPI_WS_HOST`
- `PHONEPI_ALLOW_WIDE_BIND`
- `PHONEPI_ALLOW_QUERY_TOKEN`

Health / presence / usage / wake-hook (also missing on that old copy):

- `PHONEPI_WAKE_HOOK_URL`
- `PHONEPI_WAKE_HOOK_SECRET`
- `PHONEPI_WAKE_HOOK_TIMEOUT_MS`
- `PHONEPI_PRESENCE_CONFIG` / `PHONEPI_PRESENCE_DIR` / `PHONEPI_PRESENCE_TTL_MS`
- `PHONEPI_NOTIFICATION_CAPTURE` / `PHONEPI_NOTIFICATION_POLL_SEC` / `PHONEPI_NOTIFICATION_DIR`
- `PHONEPI_LOCATION_DIR` / `PHONEPI_LOCATION_RETENTION_MONTHS`

Cluster / texting / failover front:

- `PHONEPI_SERVER_ID`
- `PHONEPI_CLUSTER_CONFIG`
- `PHONEPI_CLUSTER_ADMIN_TOKEN` (per node; never copied to peers; 32+ chars, no placeholder words)
- `PHONEPI_CLUSTER_STATUS_TOKEN` (this node's inbound peer-status token; 32+ chars)
- `PHONEPI_CLUSTER_STATUS_TOKEN_HP`
- `PHONEPI_CLUSTER_STATUS_TOKEN_DELL`
- `PHONEPI_CLUSTER_STATUS_TOKEN_BOX` (outbound: the status token that peer expects)
- `PHONEPI_CLUSTER_CONTROL_COOLDOWN_MS`
- `PHONEPI_TAILNET_SUFFIX`
- `PHONEPI_BUILD_COMMIT`
- `PHONEPI_BRIDGE_START`
- `PHONEPI_BRIDGE_STOP`
- `PHONEPI_BRIDGE_PIDFILE`
- `PHONEPI_BRIDGE_UNIT`
- `OPENMESSAGES_PORT`
- `OPENMESSAGES_READONLY`
- `PHONEPI_GMESSAGES_DATA_DIR`
- `PHONEPI_FRONT_PORT`
- `PHONEPI_BOX_HTTP_PORT`
- `PHONEPI_FAILOVER_POLL`
- `PHONEPI_HISTORY_SYNC_SEC`
- `PHONEPI_HP_HOST` `PHONEPI_HP_USER` `PHONEPI_HP_KEY` `PHONEPI_HP_HTTP_PORT`
- `PHONEPI_DELL_HOST` `PHONEPI_DELL_USER` `PHONEPI_DELL_KEY` `PHONEPI_DELL_HTTP_PORT`

Hashed failover wheels in `scripts/failover-requirements.txt` need **Python 3.12** and **glibc 2.34+** (x86-64 Linux).

Keep `tailscale serve --https=443 → 127.0.0.1:11041` on each node. Do not point Serve at 11043.

Each node has its own `PHONEPI_CLUSTER_ADMIN_TOKEN`. Owner replica pushes use that peer's `PHONEPI_CLUSTER_STATUS_TOKEN_*`, never the admin or WS token.

## SSH from the box front

Pre-seed `~/.phonepi/ssh/known_hosts` (mode 600) with HP and Dell host keys. The front uses RejectPolicy and will not trust on first use.

Use a separate key per host (`PHONEPI_HP_KEY`, `PHONEPI_DELL_KEY`). Do not reuse the WebSocket token as a key passphrase.

On HP/Dell sshd, restrict those keys. A status-only key can use `restrict,port-forwarding,permitopen="127.0.0.1:11043"` plus a forced command. History sync also needs SFTP and `sudo -n systemctl restart phonepi-server`; prefer a second key for that, with a forced command and a sudoers drop-in limited to that unit.

## Control (any one machine)

```bash
scripts/phonepi-cluster status
scripts/phonepi-cluster pin dell --confirm
scripts/phonepi-cluster promote hp --confirm
scripts/phonepi-cluster demote dell --confirm
scripts/phonepi-cluster texting-owner box --confirm
scripts/phonepi-cluster texting-owner box --confirm --force
scripts/phonepi-target pin hp|dell|box --confirm
scripts/phonepi-target auto
```

Destructive POSTs without `--confirm` / `confirm: true` are refused. Control POSTs from a read token are 403. Moving the texting owner stops the local bridge when this machine should not own it, writes `~/.phonepi/texting-owner` after a successful start/stop, and tells you to pair Google Messages on the phone. It does not tap the phone. Control is logged to `~/.phonepi/audit/cluster.jsonl` (mode 600).

## Owner minutes after merge

1. Build 1.0.33 on one machine (`cd server && npm ci && npm run build`). Copy that `dist` (or git checkout this SHA) to HP, Dell, and box. Box Python 3.12 / glibc 2.34+ for hashed failover wheels.
2. Env files: add the names above. `PHONEPI_SERVER_ID=hp|dell|box` is required on every node. Distinct per-node `PHONEPI_CLUSTER_ADMIN_TOKEN` and `PHONEPI_CLUSTER_STATUS_TOKEN`. On the box, set `PHONEPI_CLUSTER_STATUS_TOKEN_HP` and `PHONEPI_CLUSTER_STATUS_TOKEN_DELL` to those nodes' status tokens (not admin, not WS). Keep existing tokens; do not paste them into chat.
3. Copy `config/cluster.json` to `~/.phonepi/cluster.json` if missing. Pre-seed `~/.phonepi/ssh/known_hosts` (mode 600). Separate `PHONEPI_HP_KEY` / `PHONEPI_DELL_KEY`. Restrict sshd (`permitopen=127.0.0.1:11043`) and sudoers to `systemctl restart phonepi-server`.
4. Restart HP and Dell with `sudo systemctl restart phonepi-server`. Box: watchdog (phone server) + `phonepi-failover.sh start`. On the box set `PHONEPI_HTTP_BIND` to its `100.x` if HP/Dell should poll GET `/api/status` over Tailscale.
5. `phonepi-cluster status` on each. Expect HP primary, Dell standby, box fallback. One texting owner.
6. Sideload companion **0.3.9** (21) last, after all three servers accept `Authorization` on the WebSocket. Old APKs still fail over among saved hosts; they will not show Dell until this APK (or a 0.3.3+ list that already had Dell). Paste Dell's own WS token in Connect; do not copy HP's.

Dell is cold standby: leave `phonepi-server` disabled until you want it live, then `sudo systemctl enable --now phonepi-server`.
