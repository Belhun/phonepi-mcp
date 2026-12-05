# Three-server PhonePi cluster (HP > Dell > box)

Server **1.0.30**. Companion **0.3.8** (versionCode **20**). Wear is unchanged (**0.1.0** / 1). Do not deploy from this PR until the security review. This file is what to do on each machine in your own minutes.

One Node build, x86-64 Linux, Node 22. Install the same tree on HP, Dell mini, and the box. Do not enable Tailscale Funnel. Do not touch RustDesk.

Priority order is always **HP, then Dell, then box**. `phonepi-target` / `phonepi-cluster` accept `hp|dell|box|auto`. Google Messages pairs one computer; exactly one machine is the **texting owner**. Re-pairing on the phone is manual.

## What this build adds

- `config/cluster.json` — ordered server list (Tailscale names/IPs, HTTP ports). No secrets.
- Authenticated `GET /api/status` and `GET /api/cluster` on loopback HTTP (read token or WS token).
- `GET /phonepi/cluster-status` on the phone WebSocket HTTP port (same token as updates; Tailscale Serve, tailnet only).
- `POST /api/cluster/pin`, `/promote`, `/demote`, `/texting-owner` — all need `confirm: true`.
- CLI: `scripts/phonepi-cluster`, `scripts/phonepi-target pin hp|dell|box|auto`.
- Box bot-API front: `scripts/phonepi-failover.py` generalized to three backends (still `127.0.0.1:11043`).
- App Connect screen lists HP, Dell, and box, shows up/down + texting owner, Auto still fails over HP → Dell → box.

## Identical install (each machine)

From the repo root, as the PhonePi user:

```bash
cd server && npm ci && npm run build
install -d -m 700 "$HOME/.phonepi"
if [[ ! -f "$HOME/.phonepi/cluster.json" ]]; then
  install -m 600 ../config/cluster.json "$HOME/.phonepi/cluster.json"
fi
# HP / Dell (systemd user unit):
../scripts/install-phonepi-user-service.sh install
# Box (no linger): ../scripts/phonepi-watchdog.sh install && ../scripts/phonepi-watchdog.sh start
# Box bot front only: ../scripts/phonepi-failover.sh start
```

`scripts/install-phonepi-node.sh` is the same steps. It does not copy tokens and does not start a server if the env file is missing.

Set `PHONEPI_SERVER_ID` to `hp`, `dell`, or `box` on that machine. Set `PHONEPI_BUILD_COMMIT` to the short git SHA you built. Optional Tailscale HTTP bind: `PHONEPI_HTTP_BIND` to that machine's `100.x` address so peers can reach `/api/status` without Serve. Never `0.0.0.0` unless `PHONEPI_ALLOW_WIDE_BIND=1`. Never Funnel.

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
- `PHONEPI_BUILD_COMMIT`
- `PHONEPI_BRIDGE_START`
- `PHONEPI_BRIDGE_STOP`
- `OPENMESSAGES_PORT`
- `PHONEPI_GMESSAGES_DATA_DIR`
- `PHONEPI_FRONT_PORT`
- `PHONEPI_BOX_HTTP_PORT`
- `PHONEPI_FAILOVER_POLL`
- `PHONEPI_HISTORY_SYNC_SEC`
- `PHONEPI_HP_HOST` `PHONEPI_HP_USER` `PHONEPI_HP_KEY` `PHONEPI_HP_HTTP_PORT`
- `PHONEPI_DELL_HOST` `PHONEPI_DELL_USER` `PHONEPI_DELL_KEY` `PHONEPI_DELL_HTTP_PORT`

Keep `tailscale serve --https=443 → 127.0.0.1:11041` on each node. Do not point Serve at 11043.

## Control (any one machine)

```bash
scripts/phonepi-cluster status
scripts/phonepi-cluster pin dell --confirm
scripts/phonepi-cluster promote hp --confirm
scripts/phonepi-cluster demote dell --confirm
scripts/phonepi-cluster texting-owner box --confirm
scripts/phonepi-target pin hp|dell|box
scripts/phonepi-target auto
```

Destructive POSTs without `--confirm` / `confirm: true` are refused. Moving the texting owner stops the local bridge when this machine should not own it, writes `~/.phonepi/texting-owner`, and tells you to pair Google Messages on the phone. It does not tap the phone.

## Owner minutes after merge

1. Build 1.0.30 on one machine (`cd server && npm ci && npm run build`). Copy that `dist` (or git checkout this SHA) to HP, Dell, and box.
2. Env files: add the names above. `PHONEPI_SERVER_ID=hp|dell|box`. Keep existing tokens; do not paste them into chat.
3. Copy `config/cluster.json` to `~/.phonepi/cluster.json` if missing.
4. Restart HP systemd user unit, Dell the same (enable the unit; it is installed but disabled today), box watchdog. Box only: `phonepi-failover.sh start`.
5. `phonepi-cluster status` on each. Expect HP primary, Dell standby, box fallback. One texting owner.
6. Sideload companion **0.3.8** (20) last, after all three servers accept `Authorization` on the WebSocket. Old APKs still fail over among saved hosts; they will not show Dell until this APK (or a 0.3.3+ list that already had Dell).

Dell is cold standby: leave the unit disabled until you want it live, then `systemctl --user enable --now phonepi-server.service`.
