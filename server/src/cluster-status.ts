/**
 * Local / aggregated cluster status and HP > Dell > box routing.
 * Never includes tokens. Auth is applied by the HTTP layer.
 */

import { execFileSync } from "child_process";
import fs from "fs";
import { createRequire } from "module";
import {
  ClusterConfig,
  ClusterRole,
  ClusterServer,
  PinTarget,
  failoverOrder,
  roleFor,
} from "./cluster-config.js";

const require = createRequire(import.meta.url);
const startedAtMs = Date.now();

export interface BridgeState {
  installed: boolean;
  enabled: boolean;
  paired: boolean;
  connected: boolean;
}

export interface ServerStatus {
  id: string;
  name: string;
  role: ClusterRole;
  tailscaleName: string;
  tailscaleIp: string | null;
  httpPort: number;
  version: string;
  buildCommit: string;
  uptimeSeconds: number;
  up: boolean;
  phoneConnected: boolean;
  wsListening: boolean;
  self: boolean;
  textingOwner: string | null;
  bridge: BridgeState;
  error?: string;
}

export interface ClusterSnapshot {
  selfId: string;
  active: string;
  reason: string;
  pin: PinTarget;
  sticky: string | null;
  textingOwner: string | null;
  textingConflict: boolean;
  checkedAt: string;
  servers: ServerStatus[];
}

export interface BackendHealth {
  id: string;
  up: boolean;
  phoneConnected: boolean;
}

export function serverVersion(): string {
  try {
    const pkg = require("../package.json") as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

export function buildCommit(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PHONEPI_BUILD_COMMIT?.trim();
  if (fromEnv) return fromEnv.slice(0, 40);
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
  } catch {
    return "unknown";
  }
}

export function uptimeSeconds(nowMs: number = Date.now()): number {
  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
}

export function emptyBridge(): BridgeState {
  return {
    installed: false,
    enabled: false,
    paired: false,
    connected: false,
  };
}

export function pickActive(
  healths: BackendHealth[],
  order: string[],
  pin: PinTarget,
  sticky: string | null
): { active: string; reason: string; sticky: string | null } {
  const byId = new Map(healths.map((row) => [row.id, row]));
  const lookup = (id: string): BackendHealth =>
    byId.get(id) ?? { id, up: false, phoneConnected: false };

  let nextSticky = sticky;
  for (const id of order) {
    const row = lookup(id);
    if (row.up && row.phoneConnected) {
      nextSticky = id;
      break;
    }
  }

  if (pin !== "auto") {
    const pinned = lookup(pin);
    if (pinned.up) {
      return { active: pin, reason: `pinned to ${pin}`, sticky: nextSticky };
    }
  }

  for (const id of order) {
    const row = lookup(id);
    if (row.up && row.phoneConnected) {
      return {
        active: id,
        reason: `phone is on ${id}`,
        sticky: nextSticky,
      };
    }
  }

  if (nextSticky) {
    const row = lookup(nextSticky);
    if (row.up) {
      return {
        active: nextSticky,
        reason: `phone offline; last on ${nextSticky}`,
        sticky: nextSticky,
      };
    }
  }

  for (const id of order) {
    if (lookup(id).up) {
      const role = id === order[0] ? "primary" : "next available";
      return {
        active: id,
        reason: `phone offline; ${id} is ${role}`,
        sticky: nextSticky,
      };
    }
  }

  return {
    active: order[0] ?? "hp",
    reason: "all servers down",
    sticky: nextSticky,
  };
}

export function textingOwnersFromStatus(
  servers: Array<{ id: string; bridge: BridgeState; textingOwner?: string | null }>
): { running: string[]; intended: string | null; conflict: boolean } {
  const running = servers
    .filter((server) => server.bridge.connected || server.bridge.enabled)
    .map((server) => server.id);
  const intended =
    servers.map((server) => server.textingOwner).find((id) => id) ?? null;
  return {
    running,
    intended,
    conflict: running.length > 1,
  };
}

export function localStatus(options: {
  config: ClusterConfig;
  phoneConnected: boolean;
  wsListening: boolean;
  bridge: BridgeState;
  pin: PinTarget;
  textingOwner: string | null;
  version?: string;
  commit?: string;
  nowMs?: number;
}): ServerStatus {
  const { config } = options;
  const self = config.servers.find((server) => server.id === config.selfId);
  const server = self ?? config.servers[0];
  return {
    id: server.id,
    name: server.name,
    role: roleFor(config.servers, server.id),
    tailscaleName: server.tailscaleName,
    tailscaleIp: server.tailscaleIp,
    httpPort: server.httpPort,
    version: options.version ?? serverVersion(),
    buildCommit: options.commit ?? buildCommit(),
    uptimeSeconds: uptimeSeconds(options.nowMs),
    up: options.wsListening,
    phoneConnected: options.phoneConnected,
    wsListening: options.wsListening,
    self: true,
    textingOwner: options.textingOwner,
    bridge: options.bridge,
  };
}

export function aggregateCluster(options: {
  config: ClusterConfig;
  local: ServerStatus;
  peers: ServerStatus[];
  pin: PinTarget;
  sticky: string | null;
  now?: Date;
}): ClusterSnapshot {
  const servers = mergeStatuses(options.config.servers, options.local, options.peers);
  const healths: BackendHealth[] = servers.map((server) => ({
    id: server.id,
    up: server.up,
    phoneConnected: server.phoneConnected,
  }));
  const picked = pickActive(
    healths,
    failoverOrder(options.config.servers),
    options.pin,
    options.sticky
  );
  const owners = textingOwnersFromStatus(servers);
  const textingOwner = owners.intended ?? owners.running[0] ?? null;
  return {
    selfId: options.config.selfId,
    active: picked.active,
    reason: picked.reason,
    pin: options.pin,
    sticky: picked.sticky,
    textingOwner,
    textingConflict: owners.conflict,
    checkedAt: (options.now ?? new Date()).toISOString(),
    servers,
  };
}

export function snapshotForCompat(snapshot: ClusterSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {
    active: snapshot.active,
    reason: snapshot.reason,
    sticky: snapshot.sticky,
    pin: snapshot.pin,
    textingOwner: snapshot.textingOwner,
    textingConflict: snapshot.textingConflict,
    checkedAt: snapshot.checkedAt,
    selfId: snapshot.selfId,
    servers: snapshot.servers,
  };
  for (const server of snapshot.servers) {
    out[server.id] = {
      up: server.up,
      phoneConnected: server.phoneConnected,
      role: server.role,
      error: server.error,
    };
  }
  return out;
}

function mergeStatuses(
  ordered: ClusterServer[],
  local: ServerStatus,
  peers: ServerStatus[]
): ServerStatus[] {
  const byId = new Map<string, ServerStatus>();
  byId.set(local.id, local);
  for (const peer of peers) byId.set(peer.id, { ...peer, self: false });
  return ordered.map((server) => {
    const existing = byId.get(server.id);
    if (existing) return existing;
    return placeholderPeer(server, roleFor(ordered, server.id));
  });
}

export function placeholderPeer(server: ClusterServer, role: ClusterRole): ServerStatus {
  return {
    id: server.id,
    name: server.name,
    role,
    tailscaleName: server.tailscaleName,
    tailscaleIp: server.tailscaleIp,
    httpPort: server.httpPort,
    version: "unknown",
    buildCommit: "unknown",
    uptimeSeconds: 0,
    up: false,
    phoneConnected: false,
    wsListening: false,
    self: false,
    textingOwner: null,
    bridge: emptyBridge(),
    error: "unreachable",
  };
}

export function readSticky(file: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof parsed?.sticky === "string" ? parsed.sticky : null;
  } catch {
    return null;
  }
}
