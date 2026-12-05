/**
 * Ordered PhonePi server list (HP > Dell > box). One JSON file, no secrets.
 * Priority is array order. Roles: first = primary, last = fallback, middle = standby.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { isLoopbackHost, isTailscaleHost } from "./bind-host.js";
import { phonepiHome } from "./atomic-file.js";

export const CLUSTER_CONFIG_ENV = "PHONEPI_CLUSTER_CONFIG";
export const SERVER_ID_ENV = "PHONEPI_SERVER_ID";
export const TAILNET_SUFFIX_ENV = "PHONEPI_TAILNET_SUFFIX";
export const DEFAULT_TAILNET_SUFFIX = "tailcbcc46.ts.net";
export const PIN_FILE_NAME = "failover-pin";
export const TEXTING_OWNER_FILE_NAME = "texting-owner";
export const CLUSTER_IDS = ["hp", "dell", "box"] as const;
export type ClusterId = (typeof CLUSTER_IDS)[number];
export type ClusterRole = "primary" | "standby" | "fallback";
export type PinTarget = ClusterId | "auto";

export interface ClusterServer {
  id: string;
  name: string;
  tailscaleName: string;
  tailscaleIp: string | null;
  httpPort: number;
  wsPort: number;
}

export interface ClusterConfig {
  servers: ClusterServer[];
  /** Set from PHONEPI_SERVER_ID. Null when missing or not in the server list. */
  selfId: string | null;
  source: string;
}

export interface TextingOwnerRecord {
  owner: string;
  epoch: number;
}

export class ClusterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClusterConfigError";
  }
}

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

export const DEFAULT_CLUSTER_SERVERS: ClusterServer[] = [
  {
    id: "hp",
    name: "HP",
    tailscaleName: "hp1.tailcbcc46.ts.net",
    tailscaleIp: "100.108.138.113",
    httpPort: 11043,
    wsPort: 11041,
  },
  {
    id: "dell",
    name: "Dell",
    tailscaleName: "dell-mini-pc.tailcbcc46.ts.net",
    tailscaleIp: "100.79.4.36",
    httpPort: 11043,
    wsPort: 11041,
  },
  {
    id: "box",
    name: "Box",
    tailscaleName: "grokbot-box.tailcbcc46.ts.net",
    tailscaleIp: null,
    httpPort: 11045,
    wsPort: 11041,
  },
];

export function parseClusterServers(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env
): ClusterServer[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ClusterConfigError("cluster config must be an object");
  }
  const serversRaw = (raw as { servers?: unknown }).servers;
  if (!Array.isArray(serversRaw) || serversRaw.length === 0) {
    throw new ClusterConfigError("cluster config needs a non-empty servers list");
  }
  const servers: ClusterServer[] = [];
  const seen = new Set<string>();
  for (const item of serversRaw) {
    const server = parseServer(item, servers.length, env);
    if (seen.has(server.id)) {
      throw new ClusterConfigError(`duplicate server id ${server.id}`);
    }
    seen.add(server.id);
    servers.push(server);
  }
  return servers;
}

export function roleFor(servers: ClusterServer[], id: string): ClusterRole {
  const index = servers.findIndex((server) => server.id === id);
  if (index < 0) {
    throw new ClusterConfigError(`unknown server id ${id}`);
  }
  if (index === 0) return "primary";
  if (index === servers.length - 1) return "fallback";
  return "standby";
}

export function failoverOrder(servers: ClusterServer[]): string[] {
  return servers.map((server) => server.id);
}

export function parsePinTarget(
  value: string | null | undefined,
  servers: ClusterServer[]
): PinTarget | null {
  if (value == null) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "auto") return "auto";
  if (servers.some((server) => server.id === trimmed)) return trimmed as PinTarget;
  return null;
}

export function resolveSelfId(
  servers: ClusterServer[],
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const fromEnv = env[SERVER_ID_ENV]?.trim().toLowerCase();
  if (!fromEnv) return null;
  if (servers.some((server) => server.id === fromEnv)) return fromEnv;
  return null;
}

export function loadClusterConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { readFile?: (path: string) => string } = {}
): ClusterConfig {
  const readFile = options.readFile ?? ((file) => fs.readFileSync(file, "utf8"));
  const candidates = configPaths(env);
  for (const file of candidates) {
    try {
      const parsed = parseClusterServers(JSON.parse(readFile(file)), env);
      return {
        servers: parsed,
        selfId: resolveSelfId(parsed, env),
        source: file,
      };
    } catch (err) {
      if (isMissingFile(err)) continue;
      if (err instanceof ClusterConfigError) throw err;
      throw new ClusterConfigError(
        `invalid cluster config at ${file}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  return {
    servers: DEFAULT_CLUSTER_SERVERS,
    selfId: resolveSelfId(DEFAULT_CLUSTER_SERVERS, env),
    source: "built-in",
  };
}

export function pinFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(phonepiHome(env), PIN_FILE_NAME);
}

export function textingOwnerFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(phonepiHome(env), TEXTING_OWNER_FILE_NAME);
}

export function readPin(
  servers: ClusterServer[],
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (file) => fs.readFileSync(file, "utf8")
): PinTarget {
  try {
    const parsed = parsePinTarget(readFile(pinFilePath(env)), servers);
    return parsed ?? "auto";
  } catch {
    return "auto";
  }
}

export function writePin(
  target: PinTarget,
  env: NodeJS.ProcessEnv = process.env
): void {
  const file = pinFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (target === "auto") {
    try {
      fs.unlinkSync(file);
    } catch {
      // already auto
    }
    return;
  }
  atomicWrite(file, `${target}\n`);
}

export function parseTextingOwnerRecord(
  raw: string,
  servers: ClusterServer[]
): TextingOwnerRecord | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { owner?: unknown; epoch?: unknown };
      const owner = parsePinTarget(String(parsed.owner ?? ""), servers);
      const epoch = Number(parsed.epoch);
      if (!owner || owner === "auto") return null;
      if (!Number.isInteger(epoch) || epoch < 0) return null;
      return { owner, epoch };
    } catch {
      return null;
    }
  }
  const owner = parsePinTarget(trimmed, servers);
  if (!owner || owner === "auto") return null;
  return { owner, epoch: 0 };
}

export function readTextingOwnerRecord(
  servers: ClusterServer[],
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (file) => fs.readFileSync(file, "utf8")
): TextingOwnerRecord | null {
  try {
    return parseTextingOwnerRecord(readFile(textingOwnerFilePath(env)), servers);
  } catch {
    return null;
  }
}

export function readTextingOwner(
  servers: ClusterServer[],
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (file) => fs.readFileSync(file, "utf8")
): string | null {
  return readTextingOwnerRecord(servers, env, readFile)?.owner ?? null;
}

export const MAX_OWNER_EPOCH_JUMP = 1000;

export function nextOwnerEpoch(localEpoch: number, peerEpochs: number[]): number {
  return Math.max(localEpoch, 0, ...peerEpochs) + 1;
}

export function epochJumpTooLarge(localEpoch: number, incomingEpoch: number): boolean {
  return incomingEpoch > localEpoch + MAX_OWNER_EPOCH_JUMP;
}

export function textingOwnerLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(phonepiHome(env), "texting-owner.lock");
}

export async function withTextingOwnerLock<T>(
  env: NodeJS.ProcessEnv,
  fn: () => Promise<T> | T
): Promise<T> {
  const lockPath = textingOwnerLockPath(env);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 35_000;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}\n`);
        return await fn();
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          // already closed
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // raced
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      if (Date.now() > deadline) {
        throw new ClusterConfigError("texting owner lock timeout");
      }
      stealStaleOwnerLock(lockPath);
      await sleep(50);
    }
  }
}

function stealStaleOwnerLock(lockPath: string): void {
  try {
    const pid = Number(fs.readFileSync(lockPath, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 1) {
      fs.unlinkSync(lockPath);
      return;
    }
    try {
      process.kill(pid, 0);
    } catch {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // retry
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function writeTextingOwnerRecord(
  record: TextingOwnerRecord,
  servers: ClusterServer[],
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!servers.some((server) => server.id === record.owner)) {
    throw new ClusterConfigError(`unknown texting owner ${record.owner}`);
  }
  if (!Number.isInteger(record.epoch) || record.epoch < 0) {
    throw new ClusterConfigError("invalid texting owner epoch");
  }
  const file = textingOwnerFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, `${JSON.stringify({ owner: record.owner, epoch: record.epoch })}\n`);
}

export function writeTextingOwner(
  target: string,
  servers: ClusterServer[],
  env: NodeJS.ProcessEnv = process.env
): void {
  const current = readTextingOwnerRecord(servers, env);
  writeTextingOwnerRecord(
    { owner: target, epoch: current?.epoch ?? 0 },
    servers,
    env
  );
}

/** Hostnames this machine may present on its Tailscale HTTP listener. */
export function ownHostAllowlist(config: ClusterConfig): string[] {
  const self = config.servers.find((server) => server.id === config.selfId);
  if (!self) return [];
  const hosts: string[] = [];
  if (self.tailscaleName) hosts.push(self.tailscaleName.toLowerCase());
  if (self.tailscaleIp) hosts.push(self.tailscaleIp);
  return hosts;
}

export function repoClusterConfigPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "config", "cluster.json");
}

function parseServer(
  item: unknown,
  index: number,
  env: NodeJS.ProcessEnv
): ClusterServer {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new ClusterConfigError(`servers[${index}] must be an object`);
  }
  const record = item as Record<string, unknown>;
  const id = stringField(record, "id", index);
  if (id !== id.toLowerCase() || !ID_RE.test(id)) {
    throw new ClusterConfigError(`servers[${index}].id is invalid`);
  }
  const name = stringField(record, "name", index);
  const tailscaleName = stringField(record, "tailscaleName", index).toLowerCase();
  if (!isAllowedMagicDns(tailscaleName, env) && !isLoopbackHost(tailscaleName)) {
    throw new ClusterConfigError(
      `servers[${index}].tailscaleName must be a MagicDNS name on ${tailnetSuffix(env)}`
    );
  }
  let tailscaleIp: string | null = null;
  if (record.tailscaleIp != null && record.tailscaleIp !== "") {
    const ip = stringField(record, "tailscaleIp", index);
    if (!isTailscaleHost(ip)) {
      throw new ClusterConfigError(
        `servers[${index}].tailscaleIp must be a Tailscale address`
      );
    }
    tailscaleIp = ip;
  }
  return {
    id,
    name,
    tailscaleName,
    tailscaleIp,
    httpPort: portField(record, "httpPort", index, id === "box" ? 11045 : 11043),
    wsPort: portField(record, "wsPort", index, 11041),
  };
}

function stringField(
  record: Record<string, unknown>,
  key: string,
  index: number
): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ClusterConfigError(`servers[${index}].${key} is required`);
  }
  return value.trim();
}

function portField(
  record: Record<string, unknown>,
  key: string,
  index: number,
  fallback: number
): number {
  if (record[key] == null || record[key] === "") return fallback;
  const value = Number(record[key]);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ClusterConfigError(`servers[${index}].${key} is not a valid port`);
  }
  return value;
}

function configPaths(env: NodeJS.ProcessEnv): string[] {
  const paths: string[] = [];
  const flagged = env[CLUSTER_CONFIG_ENV]?.trim();
  if (flagged) paths.push(path.resolve(flagged));
  paths.push(path.join("/etc/phonepi", "cluster.json"));
  paths.push(path.join(phonepiHome(env), "cluster.json"));
  paths.push(repoClusterConfigPath());
  return paths;
}

function atomicWrite(file: string, body: string): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function isMissingFile(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
  );
}

function tailnetSuffix(env: NodeJS.ProcessEnv): string {
  const raw = env[TAILNET_SUFFIX_ENV]?.trim().toLowerCase().replace(/^\./, "");
  return raw || DEFAULT_TAILNET_SUFFIX;
}

function isAllowedMagicDns(name: string, env: NodeJS.ProcessEnv): boolean {
  const suffix = tailnetSuffix(env);
  return name === suffix || name.endsWith(`.${suffix}`);
}
