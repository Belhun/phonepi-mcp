/**
 * Exactly one Google Messages / texting owner at a time.
 * Pairing stays a manual phone step; this only starts/stops the local bridge.
 * Owner record is {owner, epoch} with a monotonic epoch; peers reject stale/split writes.
 */

import { execFileSync } from "child_process";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  ClusterConfig,
  ClusterConfigError,
  TextingOwnerRecord,
  epochJumpTooLarge,
  nextOwnerEpoch,
  readTextingOwnerRecord,
  withTextingOwnerLock,
  writeTextingOwnerRecord,
} from "./cluster-config.js";
import { phonepiHome } from "./atomic-file.js";
import { BridgeState, emptyBridge } from "./cluster-status.js";

export const BRIDGE_START_ENV = "PHONEPI_BRIDGE_START";
export const BRIDGE_STOP_ENV = "PHONEPI_BRIDGE_STOP";
export const BRIDGE_PIDFILE_ENV = "PHONEPI_BRIDGE_PIDFILE";
export const BRIDGE_UNIT_ENV = "PHONEPI_BRIDGE_UNIT";
export const BRIDGE_PORT_ENV = "OPENMESSAGES_PORT";
export const DEFAULT_BRIDGE_PORT = 11042;
export const GENERIC_BRIDGE_ERROR = "bridge command failed";
export const GENERIC_TRANSFER_ERROR = "texting owner transfer failed";
export const NO_STOP_METHOD_ERROR = "no bridge stop method configured";
export const BRIDGE_STILL_UP_ERROR = "bridge still listening after stop";
export const EPOCH_JUMP_ERROR = "owner epoch jump too large";

export const PAIR_HINT =
  "Google Messages pairs one computer at a time. After moving texting ownership, open Messages on the phone and pair this machine if it is not already paired. PhonePi does not automate re-pairing.";

export interface TextingTransferPlan {
  target: string;
  stop: string[];
  start: string[];
  pairHint: string;
  alreadyOwner: boolean;
  epoch: number;
}

export type ConfirmResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; status: number };

export function requireConfirm(body: { confirm?: unknown } | null): ConfirmResult<true> {
  if (!body || body.confirm !== true) {
    return {
      ok: false,
      status: 400,
      error: "destructive cluster action requires confirm: true (CLI: --confirm)",
    };
  }
  return { ok: true, value: true };
}

export function nextOwnerRecord(
  current: TextingOwnerRecord | null,
  target: string,
  peerEpochs: number[] = []
): TextingOwnerRecord {
  return { owner: target, epoch: nextOwnerEpoch(current?.epoch ?? 0, peerEpochs) };
}

export function applyIncomingOwnerRecord(
  local: TextingOwnerRecord | null,
  incoming: TextingOwnerRecord
): ConfirmResult<TextingOwnerRecord> {
  const localEpoch = local?.epoch ?? 0;
  if (epochJumpTooLarge(localEpoch, incoming.epoch)) {
    return { ok: false, status: 409, error: EPOCH_JUMP_ERROR };
  }
  if (!local) return { ok: true, value: incoming };
  if (incoming.epoch > local.epoch) return { ok: true, value: incoming };
  if (incoming.epoch === local.epoch && incoming.owner === local.owner) {
    return { ok: true, value: incoming };
  }
  return {
    ok: false,
    status: 409,
    error: incoming.epoch < local.epoch ? "stale owner epoch" : "owner conflict",
  };
}

export function reconcileOwnerRecord(
  local: TextingOwnerRecord | null,
  peers: Array<{ textingOwner?: string | null; textingEpoch?: number; error?: string }>
): TextingOwnerRecord | null {
  let best = local;
  for (const peer of peers) {
    if (peer.error) continue;
    const owner = peer.textingOwner;
    const epoch = Number(peer.textingEpoch);
    if (!owner || !Number.isInteger(epoch) || epoch < 0) continue;
    if (!best || epoch > best.epoch) best = { owner, epoch };
  }
  return best;
}

export function mayStartLocalBridge(
  selfId: string | null,
  env: NodeJS.ProcessEnv = process.env,
  servers: ClusterConfig["servers"] = []
): boolean {
  if (!selfId) return false;
  const record = readTextingOwnerRecord(servers, env);
  return record?.owner === selfId;
}

export function planTextingTransfer(options: {
  target: string;
  config: ClusterConfig;
  running: string[];
  confirm: boolean;
  current?: TextingOwnerRecord | null;
  peerEpochs?: number[];
}): ConfirmResult<TextingTransferPlan> {
  if (!options.confirm) {
    return {
      ok: false,
      status: 400,
      error: "destructive cluster action requires confirm: true (CLI: --confirm)",
    };
  }
  if (!options.config.servers.some((server) => server.id === options.target)) {
    return {
      ok: false,
      status: 400,
      error: `unknown texting owner ${options.target}`,
    };
  }
  const uniqueRunning = [...new Set(options.running)];
  const stop = uniqueRunning.filter((id) => id !== options.target);
  const start =
    uniqueRunning.includes(options.target) ? [] : [options.target];
  const current = options.current ?? null;
  const alreadyOwner =
    uniqueRunning.length === 1 && uniqueRunning[0] === options.target;
  return {
    ok: true,
    value: {
      target: options.target,
      stop,
      start,
      pairHint: PAIR_HINT,
      alreadyOwner,
      epoch: alreadyOwner
        ? current?.epoch ?? 0
        : nextOwnerEpoch(current?.epoch ?? 0, options.peerEpochs ?? []),
    },
  };
}

export function assertExclusiveOwner(running: string[]): {
  ok: boolean;
  running: string[];
  conflict: boolean;
} {
  const unique = [...new Set(running)];
  return {
    ok: unique.length <= 1,
    running: unique,
    conflict: unique.length > 1,
  };
}

export function applyLocalTextingOwner(options: {
  target: string;
  config: ClusterConfig;
  running: string[];
  confirm: boolean;
  env?: NodeJS.ProcessEnv;
  inspect?: () => BridgeState;
  stopBridge?: () => Promise<void> | void;
  startBridge?: () => Promise<void> | void;
  incoming?: TextingOwnerRecord | null;
  peerEpochs?: number[];
  reconciled?: TextingOwnerRecord | null;
}): Promise<{
  ok: boolean;
  status: number;
  plan?: TextingTransferPlan;
  bridge?: BridgeState;
  error?: string;
  pairHint: string;
  record?: TextingOwnerRecord;
}> {
  const env = options.env ?? process.env;
  return withTextingOwnerLock(env, async () => {
    const fileRecord = readTextingOwnerRecord(options.config.servers, env);
    const current = options.reconciled ?? fileRecord;
    if (options.incoming) {
      const accepted = applyIncomingOwnerRecord(current, options.incoming);
      if (!accepted.ok) {
        return {
          ok: false,
          status: accepted.status,
          error: accepted.error,
          pairHint: PAIR_HINT,
        };
      }
      return applyAcceptedRecord(accepted.value, options, env);
    }
    const planned = planTextingTransfer({
      ...options,
      current,
      peerEpochs: options.peerEpochs,
    });
    if (!planned.ok) {
      return {
        ok: false,
        status: planned.status,
        error: planned.error,
        pairHint: PAIR_HINT,
      };
    }
    const next = { owner: options.target, epoch: planned.value.epoch };
    return applyAcceptedRecord(next, options, env, planned.value);
  });
}

async function applyAcceptedRecord(
  record: TextingOwnerRecord,
  options: {
    target: string;
    config: ClusterConfig;
    running: string[];
    inspect?: () => BridgeState;
    stopBridge?: () => Promise<void> | void;
    startBridge?: () => Promise<void> | void;
  },
  env: NodeJS.ProcessEnv,
  plan?: TextingTransferPlan
): Promise<{
  ok: boolean;
  status: number;
  plan?: TextingTransferPlan;
  bridge?: BridgeState;
  error?: string;
  pairHint: string;
  record?: TextingOwnerRecord;
}> {
  const selfId = options.config.selfId;
  const value =
    plan ??
    (() => {
      const planned = planTextingTransfer({
        target: record.owner,
        config: options.config,
        running: options.running,
        confirm: true,
        current: record,
      });
      if (planned.ok) return planned.value;
      return {
        target: record.owner,
        stop: selfId && selfId !== record.owner ? [selfId] : [],
        start: selfId === record.owner ? [selfId] : [],
        pairHint: PAIR_HINT,
        alreadyOwner: false,
        epoch: record.epoch,
      };
    })();
  const startBridge =
    options.startBridge ?? (() => startLocalBridge(env, { force: true }));
  try {
    if (selfId && record.owner !== selfId) {
      const open = await portOpen(bridgePort(env));
      if (options.stopBridge) {
        await options.stopBridge();
        if (await portOpen(bridgePort(env))) {
          throw new ClusterConfigError(BRIDGE_STILL_UP_ERROR);
        }
      } else if (hasBridgeStopMethod(env)) {
        await stopLocalBridge(env);
      } else if (open || value.stop.includes(selfId)) {
        throw new ClusterConfigError(NO_STOP_METHOD_ERROR);
      }
    }
    if (selfId && value.start.includes(selfId) && record.owner === selfId) {
      await startBridge();
    }
    writeTextingOwnerRecord(record, options.config.servers, env);
    return {
      ok: true,
      status: 200,
      plan: { ...value, epoch: record.epoch },
      bridge: (options.inspect ?? (() => inspectBridge(env)))(),
      pairHint: PAIR_HINT,
      record,
    };
  } catch {
    return {
      ok: false,
      status: 500,
      error: GENERIC_TRANSFER_ERROR,
      pairHint: PAIR_HINT,
    };
  }
}

export function inspectBridge(env: NodeJS.ProcessEnv = process.env): BridgeState {
  const state: BridgeState = emptyBridge();
  const dataDir =
    env.PHONEPI_GMESSAGES_DATA_DIR?.trim() ||
    path.join(os.homedir(), ".local", "share", "phonepi-gmessages");
  const session = path.join(dataDir, "session.json");
  state.paired = fs.existsSync(session);
  state.installed =
    Boolean(env[BRIDGE_START_ENV]?.trim()) ||
    fs.existsSync(path.join(repoRoot(), "messages-bridge", "phonepi-gmessages")) ||
    fs.existsSync("/workspace/phonepi-linux/get-texts.sh");
  const port = bridgePort(env);
  void port;
  return state;
}

export async function inspectBridgeAsync(
  env: NodeJS.ProcessEnv = process.env
): Promise<BridgeState> {
  const state = inspectBridge(env);
  const port = bridgePort(env);
  state.connected = await portOpen(port);
  state.enabled = state.connected;
  return state;
}

export function bridgePort(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env[BRIDGE_PORT_ENV] || DEFAULT_BRIDGE_PORT);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535
    ? parsed
    : DEFAULT_BRIDGE_PORT;
}

export function bridgePidfilePath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env[BRIDGE_PIDFILE_ENV]?.trim() ||
    path.join(phonepiHome(env), "gmessages.pid")
  );
}

export function hasBridgeStopMethod(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[BRIDGE_STOP_ENV]?.trim()) return true;
  if (env[BRIDGE_UNIT_ENV]?.trim()) return true;
  return fs.existsSync(bridgePidfilePath(env));
}

export async function stopLocalBridge(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (!hasBridgeStopMethod(env)) {
    throw new ClusterConfigError(NO_STOP_METHOD_ERROR);
  }
  const cmd = env[BRIDGE_STOP_ENV]?.trim();
  if (cmd) {
    runArgv(cmd);
    await assertPortClosed(env);
    return;
  }
  const unit = env[BRIDGE_UNIT_ENV]?.trim();
  if (unit) {
    stopUnit(unit);
    await assertPortClosed(env);
    return;
  }
  stopPidfile(env);
  await assertPortClosed(env);
}

export async function startLocalBridge(
  env: NodeJS.ProcessEnv = process.env,
  options: { force?: boolean; selfId?: string | null; servers?: ClusterConfig["servers"] } = {}
): Promise<void> {
  if (!options.force) {
    const allowed = mayStartLocalBridge(
      options.selfId ?? null,
      env,
      options.servers ?? []
    );
    if (!allowed) {
      throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
    }
  }
  const cmd = env[BRIDGE_START_ENV]?.trim();
  if (cmd) {
    runArgv(cmd);
    return;
  }
  throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
}

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function runArgv(cmd: string): void {
  const parts = cmd.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
  }
  try {
    execFileSync(parts[0], parts.slice(1), {
      stdio: "ignore",
      timeout: 30_000,
      shell: false,
    });
  } catch {
    throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
  }
}

function stopUnit(unit: string): void {
  if (!/^[a-zA-Z0-9@._:-]+$/.test(unit)) {
    throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
  }
  try {
    execFileSync("systemctl", ["stop", unit], {
      stdio: "ignore",
      timeout: 15_000,
      shell: false,
    });
  } catch {
    try {
      execFileSync("systemctl", ["--user", "stop", unit], {
        stdio: "ignore",
        timeout: 15_000,
        shell: false,
      });
    } catch {
      throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
    }
  }
}

function stopPidfile(env: NodeJS.ProcessEnv): void {
  const file = bridgePidfilePath(env);
  if (!fs.existsSync(file)) {
    throw new ClusterConfigError(NO_STOP_METHOD_ERROR);
  }
  const raw = fs.readFileSync(file, "utf8").trim();
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 1) {
    throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
  }
  if (!pidCmdlineLooksLikeBridge(pid)) {
    throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") throw new ClusterConfigError(GENERIC_BRIDGE_ERROR);
  }
}

const BRIDGE_CMDLINE_MARKERS = [
  "get-texts",
  "gmessages",
  "openmessages",
  "open-messages",
  "phonepi-gmessages",
];

export function pidCmdlineLooksLikeBridge(pid: number): boolean {
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    const text = cmd.toLowerCase();
    return BRIDGE_CMDLINE_MARKERS.some((marker) => text.includes(marker));
  } catch {
    return false;
  }
}

async function assertPortClosed(env: NodeJS.ProcessEnv): Promise<void> {
  const port = bridgePort(env);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!(await portOpen(port))) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (await portOpen(port)) {
    throw new ClusterConfigError(BRIDGE_STILL_UP_ERROR);
  }
}

function portOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(1500, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}
