/**
 * Exactly one Google Messages / texting owner at a time.
 * Pairing stays a manual phone step; this only starts/stops the local bridge.
 */

import { spawnSync } from "child_process";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  ClusterConfig,
  ClusterConfigError,
  writeTextingOwner,
} from "./cluster-config.js";
import { BridgeState, emptyBridge } from "./cluster-status.js";

export const BRIDGE_START_ENV = "PHONEPI_BRIDGE_START";
export const BRIDGE_STOP_ENV = "PHONEPI_BRIDGE_STOP";
export const BRIDGE_PORT_ENV = "OPENMESSAGES_PORT";
export const DEFAULT_BRIDGE_PORT = 11042;

export const PAIR_HINT =
  "Google Messages pairs one computer at a time. After moving texting ownership, open Messages on the phone and pair this machine if it is not already paired. PhonePi does not automate re-pairing.";

export interface TextingTransferPlan {
  target: string;
  stop: string[];
  start: string[];
  pairHint: string;
  alreadyOwner: boolean;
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

export function planTextingTransfer(options: {
  target: string;
  config: ClusterConfig;
  running: string[];
  confirm: boolean;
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
  return {
    ok: true,
    value: {
      target: options.target,
      stop,
      start,
      pairHint: PAIR_HINT,
      alreadyOwner: uniqueRunning.length === 1 && uniqueRunning[0] === options.target,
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
}): Promise<{
  ok: boolean;
  status: number;
  plan?: TextingTransferPlan;
  bridge?: BridgeState;
  error?: string;
  pairHint: string;
}> {
  const planned = planTextingTransfer(options);
  if (!planned.ok) {
    return Promise.resolve({
      ok: false,
      status: planned.status,
      error: planned.error,
      pairHint: PAIR_HINT,
    });
  }
  const env = options.env ?? process.env;
  writeTextingOwner(options.target, options.config.servers, env);
  return applyPlan(planned.value, options.config.selfId, {
    stopBridge: options.stopBridge ?? (() => stopLocalBridge(env)),
    startBridge: options.startBridge ?? (() => startLocalBridge(env)),
    inspect: options.inspect ?? (() => inspectBridge(env)),
  });
}

async function applyPlan(
  plan: TextingTransferPlan,
  selfId: string,
  actions: {
    stopBridge: () => Promise<void> | void;
    startBridge: () => Promise<void> | void;
    inspect: () => BridgeState;
  }
): Promise<{
  ok: boolean;
  status: number;
  plan: TextingTransferPlan;
  bridge: BridgeState;
  pairHint: string;
}> {
  if (plan.stop.includes(selfId)) {
    await actions.stopBridge();
  }
  if (plan.start.includes(selfId)) {
    await actions.startBridge();
  }
  return {
    ok: true,
    status: 200,
    plan,
    bridge: actions.inspect(),
    pairHint: plan.pairHint,
  };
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
  // connected is filled by the caller when they await portCheck; sync inspect
  // only reports files. Use inspectBridgeAsync for the port.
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

export async function stopLocalBridge(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const cmd = env[BRIDGE_STOP_ENV]?.trim();
  if (cmd) {
    runShell(cmd);
    return;
  }
  const port = bridgePort(env);
  await closePort(port);
}

export async function startLocalBridge(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const cmd = env[BRIDGE_START_ENV]?.trim();
  if (cmd) {
    runShell(cmd);
    return;
  }
  throw new ClusterConfigError(
    `no ${BRIDGE_START_ENV} set; start the Google Messages bridge on this machine, then pair it on the phone`
  );
}

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function runShell(cmd: string): void {
  const result = spawnSync("/bin/bash", ["-lc", cmd], {
    stdio: "ignore",
    timeout: 30_000,
  });
  if (result.status !== 0) {
    throw new ClusterConfigError("bridge command failed");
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

async function closePort(port: number): Promise<void> {
  spawnSync("fuser", ["-k", `${port}/tcp`], { stdio: "ignore", timeout: 5000 });
}
