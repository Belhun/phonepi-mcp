#!/usr/bin/env node
/**
 * phonepi-cluster — view HP/Dell/box, pin, and move texting ownership.
 * Talks to the local loopback API. Never prints tokens.
 *
 *   phonepi-cluster status
 *   phonepi-cluster pin hp|dell|box|auto --confirm
 *   phonepi-cluster promote <id> --confirm
 *   phonepi-cluster demote <id> --confirm
 *   phonepi-cluster texting-owner <id> --confirm [--force]
 *   phonepi-cluster text-wake-setup --confirm [--standby] [--allow-box]
 *   phonepi-cluster text-wake-rotate-feed --confirm [--allow-box]
 */

import http from "http";
import { loadClusterConfig, failoverOrder } from "./cluster-config.js";
import { DEFAULT_HTTP_PORT } from "./loopback-http.js";
import { applyTextWakeSetup } from "./text-wake-setup.js";

const env = process.env;
const config = loadClusterConfig(env);
const port = Number(env.PHONEPI_HTTP_PORT || DEFAULT_HTTP_PORT);

function cliToken(write: boolean): string {
  const admin = env.PHONEPI_CLUSTER_ADMIN_TOKEN?.trim() || "";
  if (write) return admin || env.PHONEPI_WS_TOKEN?.trim() || "";
  return (
    env.PHONEPI_READ_TOKEN?.trim() ||
    env.PHONEPI_CLUSTER_STATUS_TOKEN?.trim() ||
    admin ||
    env.PHONEPI_WS_TOKEN?.trim() ||
    ""
  );
}

function usage(code: number): never {
  console.error(`usage: phonepi-cluster status
       phonepi-cluster pin hp|dell|box|auto --confirm
       phonepi-cluster promote <id> --confirm
       phonepi-cluster demote <id> --confirm
       phonepi-cluster texting-owner <id> --confirm [--force]
       phonepi-cluster text-wake-setup --confirm [--standby] [--allow-box]
       phonepi-cluster text-wake-rotate-feed --confirm [--allow-box]`);
  process.exit(code);
}

function hasConfirm(argv: string[]): boolean {
  return argv.includes("--confirm");
}

function request(
  pathname: string,
  method: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...(cliToken(method !== "GET")
            ? { Authorization: `Bearer ${cliToken(method !== "GET")}` }
            : {}),
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            json = { text: raw };
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function printStatus(json: Record<string, unknown>): void {
  const servers = Array.isArray(json.servers) ? json.servers : [];
  console.log(
    `active: ${String(json.active ?? "?").toUpperCase()}  - ${json.reason ?? ""}`
  );
  console.log(
    `pin: ${json.pin ?? "auto"}  texting owner: ${json.textingOwner ?? "none"}${
      json.textingConflict ? "  CONFLICT" : ""
    }`
  );
  for (const row of servers) {
    const server = row as Record<string, unknown>;
    const bridge = (server.bridge ?? {}) as Record<string, unknown>;
    console.log(
      `  ${String(server.name ?? server.id).padEnd(6)} ${String(server.role).padEnd(8)} ` +
        `server ${server.up ? "up" : "DOWN"}  phone ${
          server.phoneConnected ? "CONNECTED" : "not here"
        }  ` +
        `v${server.version ?? "?"} ${server.buildCommit ?? ""}  ` +
        `bridge ${bridge.connected ? "up" : "down"}` +
        (server.error ? `  (${server.error})` : "")
    );
  }
  if (json.pairHint) console.log(String(json.pairHint));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "status";
  const ids = failoverOrder(config.servers).join("|");

  if (cmd === "status" || cmd === "-h" || cmd === "--help") {
    if (cmd !== "status") usage(0);
    const res = await request("/api/cluster", "GET");
    if (res.status !== 200) {
      console.error(
        `cluster API ${res.status} on 127.0.0.1:${port}: ${res.json.text ?? "error"}`
      );
      process.exit(1);
    }
    printStatus(res.json);
    return;
  }

  if (!hasConfirm(argv)) {
    console.error("refusing without --confirm");
    usage(2);
  }

  if (cmd === "text-wake-setup" || cmd === "text-wake-rotate-feed") {
    const result = applyTextWakeSetup({
      confirm: true,
      standby: argv.includes("--standby"),
      allowBox: argv.includes("--allow-box"),
      rotateFeed: cmd === "text-wake-rotate-feed",
      url: env.PHONEPI_TEXT_WAKE_URL,
      key: env.PHONEPI_TEXT_WAKE_KEY,
      hmacSecret: env.PHONEPI_TEXT_WAKE_HMAC_SECRET,
      restart: true,
    });
    if (!result.ok) {
      console.error(result.error ?? "text wake setup failed");
      process.exit(1);
    }
    console.log(
      result.createdToken
        ? "text wake env updated (feed token generated on this machine)"
        : "text wake env updated"
    );
    return;
  }

  if (cmd === "pin" || cmd === "promote" || cmd === "demote" || cmd === "texting-owner") {
    const target = argv[1];
    if (!target) usage(2);
    const path =
      cmd === "pin"
        ? "/api/cluster/pin"
        : cmd === "promote"
          ? "/api/cluster/promote"
          : cmd === "demote"
            ? "/api/cluster/demote"
            : "/api/cluster/texting-owner";
    const res = await request(path, "POST", {
      target,
      confirm: true,
      force: argv.includes("--force"),
    });
    if (res.status >= 400 || res.status === 207) {
      console.error(res.json.text ?? res.json.error ?? `HTTP ${res.status}`);
      if (res.json.pairHint) console.error(String(res.json.pairHint));
      process.exit(1);
    }
    printStatus(res.json);
    return;
  }

  console.error(`unknown command ${cmd} (servers: ${ids})`);
  usage(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
