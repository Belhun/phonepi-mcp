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
let cachedBuildCommit: string | null = null;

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
  textingEpoch: number;
  bridge: BridgeState;
  error?: string;
  textWakeGroupInbound?: boolean | null;
  textWakeFailed?: number;
  textWakeLimited?: number;
}

export interface ClusterSnapshot {
  selfId: string | null;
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
  if (cachedBuildCommit != null) return cachedBuildCommit;
  try {
    cachedBuildCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
    return cachedBuildCommit;
  } catch {
    cachedBuildCommit = "unknown";
    return cachedBuildCommit;
  }
}

export function resetBuildCommitCacheForTests(): void {
  cachedBuildCommit = null;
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
  servers: Array<{
    id: string;
    bridge: BridgeState;
    textingOwner?: string | null;
    textingEpoch?: number;
  }>
): { running: string[]; intended: string | null; conflict: boolean } {
  const running = servers
    .filter((server) => server.bridge.connected || server.bridge.enabled)
    .map((server) => server.id);
  let intended: string | null = null;
  let bestEpoch = -1;
  for (const server of servers) {
    const owner = server.textingOwner;
    if (!owner) continue;
    const epoch = Number(server.textingEpoch);
    const n = Number.isInteger(epoch) && epoch >= 0 ? epoch : 0;
    if (n > bestEpoch) {
      bestEpoch = n;
      intended = owner;
    }
  }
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
  textingEpoch?: number;
  version?: string;
  commit?: string;
  nowMs?: number;
  textWakeGroupInbound?: boolean | null;
  textWakeFailed?: number;
  textWakeLimited?: number;
}): ServerStatus {
  const { config } = options;
  const self = config.selfId
    ? config.servers.find((server) => server.id === config.selfId)
    : undefined;
  if (!self) {
    return {
      id: "unknown",
      name: "unknown",
      role: "fallback",
      tailscaleName: "",
      tailscaleIp: null,
      httpPort: 0,
      version: options.version ?? serverVersion(),
      buildCommit: options.commit ?? buildCommit(),
      uptimeSeconds: uptimeSeconds(options.nowMs),
      up: false,
      phoneConnected: false,
      wsListening: false,
      self: false,
      textingOwner: options.textingOwner,
      textingEpoch: options.textingEpoch ?? 0,
      bridge: options.bridge,
      error: "PHONEPI_SERVER_ID is required",
      textWakeGroupInbound: options.textWakeGroupInbound ?? null,
      textWakeFailed: options.textWakeFailed ?? 0,
      textWakeLimited: options.textWakeLimited ?? 0,
    };
  }
  return {
    id: self.id,
    name: self.name,
    role: roleFor(config.servers, self.id),
    tailscaleName: self.tailscaleName,
    tailscaleIp: self.tailscaleIp,
    httpPort: self.httpPort,
    version: options.version ?? serverVersion(),
    buildCommit: options.commit ?? buildCommit(),
    uptimeSeconds: uptimeSeconds(options.nowMs),
    up: options.wsListening,
    phoneConnected: options.phoneConnected,
    wsListening: options.wsListening,
    self: true,
    textingOwner: options.textingOwner,
    textingEpoch: options.textingEpoch ?? 0,
    bridge: options.bridge,
    textWakeGroupInbound: options.textWakeGroupInbound ?? null,
    textWakeFailed: options.textWakeFailed ?? 0,
    textWakeLimited: options.textWakeLimited ?? 0,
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
  const known = new Set(ordered.map((server) => server.id));
  const byId = new Map<string, ServerStatus>();
  if (known.has(local.id)) byId.set(local.id, local);
  for (const peer of peers) {
    if (!known.has(peer.id)) continue;
    if (peer.id === local.id) continue;
    byId.set(peer.id, { ...peer, id: peer.id, self: false });
  }
  return ordered.map((server) => {
    const existing = byId.get(server.id);
    if (existing) {
      return {
        ...existing,
        id: server.id,
        name: server.name,
        role: roleFor(ordered, server.id),
        tailscaleName: server.tailscaleName,
        tailscaleIp: server.tailscaleIp,
        httpPort: server.httpPort,
        self: existing.id === local.id && local.self,
      };
    }
    return placeholderPeer(server, roleFor(ordered, server.id));
  });
}

export function parsePeerStatus(
  raw: unknown,
  expected: ClusterServer,
  ordered: ClusterServer[]
): ServerStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.up !== "boolean" && typeof rec.wsListening !== "boolean") {
    return null;
  }
  const bridge = parseBridge(rec.bridge);
  const ownerRaw = rec.textingOwner;
  const textingOwner =
    typeof ownerRaw === "string" && ordered.some((server) => server.id === ownerRaw)
      ? ownerRaw
      : null;
  const epoch = Number(rec.textingEpoch);
  return {
    id: expected.id,
    name: expected.name,
    role: roleFor(ordered, expected.id),
    tailscaleName: expected.tailscaleName,
    tailscaleIp: expected.tailscaleIp,
    httpPort: expected.httpPort,
    version: typeof rec.version === "string" ? rec.version.slice(0, 64) : "unknown",
    buildCommit:
      typeof rec.buildCommit === "string" ? rec.buildCommit.slice(0, 40) : "unknown",
    uptimeSeconds: finiteInt(rec.uptimeSeconds),
    up: rec.up === true || rec.wsListening === true,
    phoneConnected: rec.phoneConnected === true,
    wsListening: rec.wsListening === true,
    self: false,
    textingOwner,
    textingEpoch: Number.isInteger(epoch) && epoch >= 0 ? epoch : 0,
    bridge,
    textWakeGroupInbound:
      rec.textWakeGroupInbound === true
        ? true
        : rec.textWakeGroupInbound === false
          ? false
          : null,
    textWakeFailed: finiteInt(rec.textWakeFailed),
    textWakeLimited: finiteInt(rec.textWakeLimited),
  };
}

function parseBridge(raw: unknown): BridgeState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyBridge();
  const rec = raw as Record<string, unknown>;
  return {
    installed: rec.installed === true,
    enabled: rec.enabled === true,
    paired: rec.paired === true,
    connected: rec.connected === true,
  };
}

function finiteInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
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
    textingEpoch: 0,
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
