/**
 * Authenticated cluster status and control on the loopback HTTP API.
 * GET /api/status, GET /api/cluster, POST /api/cluster/{pin,promote,demote,texting-owner}.
 * Destructive POSTs need confirm: true. Never logs tokens.
 */

import http from "http";
import type { IncomingMessage, ServerResponse } from "http";
import {
  ClusterConfig,
  ClusterServer,
  PinTarget,
  clusterHostAllowlist,
  failoverOrder,
  loadClusterConfig,
  parsePinTarget,
  readPin,
  readTextingOwner,
  roleFor,
  writePin,
} from "./cluster-config.js";
import {
  ClusterSnapshot,
  ServerStatus,
  aggregateCluster,
  localStatus,
  placeholderPeer,
  snapshotForCompat,
} from "./cluster-status.js";
import {
  PAIR_HINT,
  applyLocalTextingOwner,
  inspectBridgeAsync,
  requireConfirm,
} from "./texting-owner.js";
import {
  loadReadAuth,
  matchReadBot,
  readTokenFromHttpRequest,
  type ReadAuthState,
} from "./read-auth.js";
import { tokenFromHttpRequest, tokenMatches, wsTokenFromEnv } from "./ws-token.js";
import { isLoopbackHost, isTailscaleHost } from "./bind-host.js";

export const CLUSTER_STATUS_PATH = "/api/status";
export const CLUSTER_PATH = "/api/cluster";
export const CLUSTER_FAILOVER_PATH = "/api/failover";
export const PHONEPI_CLUSTER_STATUS_PATH = "/phonepi/cluster-status";

const MAX_BODY = 64_000;
const PEER_TIMEOUT_MS = 3000;

export interface ClusterHttpContext {
  config: ClusterConfig;
  phoneConnected: () => boolean;
  wsListening: () => boolean;
  readAuth?: ReadAuthState;
  env?: NodeJS.ProcessEnv;
  fetchPeer?: (server: ClusterServer, headers: Record<string, string>) => Promise<ServerStatus>;
  log?: (line: string) => void;
}

export function isClusterPath(pathname: string): boolean {
  return (
    pathname === CLUSTER_STATUS_PATH ||
    pathname === CLUSTER_PATH ||
    pathname === CLUSTER_FAILOVER_PATH ||
    pathname === `${CLUSTER_PATH}/pin` ||
    pathname === `${CLUSTER_PATH}/promote` ||
    pathname === `${CLUSTER_PATH}/demote` ||
    pathname === `${CLUSTER_PATH}/texting-owner` ||
    pathname === PHONEPI_CLUSTER_STATUS_PATH
  );
}

export function authorizeClusterRequest(
  req: IncomingMessage,
  options: { readAuth?: ReadAuthState; env?: NodeJS.ProcessEnv }
): { ok: true; callerId: string } | { ok: false; status: number; text: string } {
  const env = options.env ?? process.env;
  const state = options.readAuth ?? loadReadAuth(env);
  const provided =
    readTokenFromHttpRequest(req) || tokenFromHttpRequest(req, env);
  if (provided) {
    const bot = matchReadBot(state, provided);
    if (bot) return { ok: true, callerId: bot.id };
    const ws = wsTokenFromEnv(env);
    if (ws && tokenMatches(ws, provided)) return { ok: true, callerId: "ws" };
  }
  return { ok: false, status: 401, text: "Missing or invalid cluster token" };
}

export async function handleClusterRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ClusterHttpContext,
  options: { readOnly?: boolean } = {}
): Promise<boolean> {
  const pathname = requestPath(req);
  if (!isClusterPath(pathname)) return false;
  if (options.readOnly && pathname !== PHONEPI_CLUSTER_STATUS_PATH && pathname !== CLUSTER_STATUS_PATH) {
    return false;
  }

  const auth = authorizeClusterRequest(req, ctx);
  if (!auth.ok) {
    sendJson(res, auth.status, { text: auth.text, isError: true });
    return true;
  }

  if (pathname === CLUSTER_STATUS_PATH || pathname === PHONEPI_CLUSTER_STATUS_PATH) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { text: "Method not allowed", isError: true });
      return true;
    }
    const status = await buildLocalStatus(ctx);
    sendJson(res, 200, status as unknown as Record<string, unknown>);
    return true;
  }

  if (pathname === CLUSTER_PATH || pathname === CLUSTER_FAILOVER_PATH) {
    if (req.method !== "GET") {
      sendJson(res, 405, { text: "Method not allowed", isError: true });
      return true;
    }
    const snapshot = await buildSnapshot(ctx, auth.callerId);
    sendJson(
      res,
      200,
      pathname === CLUSTER_FAILOVER_PATH
        ? snapshotForCompat(snapshot)
        : (snapshot as unknown as Record<string, unknown>)
    );
    return true;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { text: "Method not allowed", isError: true });
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400;
    sendJson(res, status, {
      text: status === 413 ? "Request body too large" : "Invalid JSON",
      isError: true,
    });
    return true;
  }

  const env = ctx.env ?? process.env;
  if (pathname === `${CLUSTER_PATH}/pin` || pathname === `${CLUSTER_PATH}/promote`) {
    const confirmed = requireConfirm(body);
    if (!confirmed.ok) {
      sendJson(res, confirmed.status, { text: confirmed.error, isError: true });
      return true;
    }
    const target = parsePinTarget(String(body.target ?? body.id ?? ""), ctx.config.servers);
    if (!target) {
      sendJson(res, 400, {
        text: `target must be auto or one of: ${failoverOrder(ctx.config.servers).join("|")}`,
        isError: true,
      });
      return true;
    }
    if (pathname.endsWith("/promote") && target === "auto") {
      sendJson(res, 400, { text: "promote needs a server id, not auto", isError: true });
      return true;
    }
    writePin(target, env);
    ctx.log?.(`cluster pin -> ${target} caller=${auth.callerId}`);
    const snapshot = await buildSnapshot(ctx, auth.callerId);
    sendJson(res, 200, { ok: true, ...snapshot } as unknown as Record<string, unknown>);
    return true;
  }

  if (pathname === `${CLUSTER_PATH}/demote`) {
    const confirmed = requireConfirm(body);
    if (!confirmed.ok) {
      sendJson(res, confirmed.status, { text: confirmed.error, isError: true });
      return true;
    }
    const target = parsePinTarget(String(body.target ?? body.id ?? ""), ctx.config.servers);
    if (!target || target === "auto") {
      sendJson(res, 400, { text: "demote needs a server id", isError: true });
      return true;
    }
    const current = readPin(ctx.config.servers, env);
    const textingOwner = readTextingOwner(ctx.config.servers, env);
    if (textingOwner === target) {
      sendJson(res, 409, {
        text: `${target} is the texting owner; move texting ownership first`,
        isError: true,
        pairHint: PAIR_HINT,
      });
      return true;
    }
    if (current === target) writePin("auto", env);
    ctx.log?.(`cluster demote ${target} caller=${auth.callerId}`);
    const snapshot = await buildSnapshot(ctx, auth.callerId);
    sendJson(res, 200, { ok: true, ...snapshot } as unknown as Record<string, unknown>);
    return true;
  }

  if (pathname === `${CLUSTER_PATH}/texting-owner`) {
    const confirmed = requireConfirm(body);
    if (!confirmed.ok) {
      sendJson(res, confirmed.status, { text: confirmed.error, isError: true });
      return true;
    }
    const target = parsePinTarget(String(body.target ?? body.id ?? ""), ctx.config.servers);
    if (!target || target === "auto") {
      sendJson(res, 400, { text: "texting-owner needs a server id", isError: true });
      return true;
    }
    const local = await buildLocalStatus(ctx);
    const snapshot = await buildSnapshot(ctx, auth.callerId);
    const running = snapshot.servers
      .filter((server) => server.bridge.connected || server.bridge.enabled)
      .map((server) => server.id);
    try {
      const result = await applyLocalTextingOwner({
        target,
        config: ctx.config,
        running,
        confirm: true,
        env,
        inspect: () => local.bridge,
      });
      ctx.log?.(`cluster texting-owner -> ${target} caller=${auth.callerId}`);
      sendJson(res, result.status, {
        ok: result.ok,
        textingOwner: target,
        plan: result.plan,
        pairHint: result.pairHint,
        error: result.error,
        servers: (await buildSnapshot(ctx, auth.callerId)).servers,
      });
    } catch (err) {
      sendJson(res, 500, {
        text: err instanceof Error ? err.message : "texting owner transfer failed",
        isError: true,
        pairHint: PAIR_HINT,
      });
    }
    return true;
  }

  return false;
}

export async function buildLocalStatus(ctx: ClusterHttpContext): Promise<ServerStatus> {
  const env = ctx.env ?? process.env;
  const bridge = await inspectBridgeAsync(env);
  const owner = readTextingOwner(ctx.config.servers, env);
  if (owner === ctx.config.selfId) bridge.enabled = true;
  return localStatus({
    config: ctx.config,
    phoneConnected: ctx.phoneConnected(),
    wsListening: ctx.wsListening(),
    bridge,
    pin: readPin(ctx.config.servers, env),
    textingOwner: owner,
  });
}

export async function buildSnapshot(
  ctx: ClusterHttpContext,
  callerId: string
): Promise<ClusterSnapshot> {
  const env = ctx.env ?? process.env;
  const local = await buildLocalStatus(ctx);
  const headers = peerHeaders(env, callerId);
  const peers = await Promise.all(
    ctx.config.servers
      .filter((server) => server.id !== ctx.config.selfId)
      .map((server) => fetchPeerStatus(server, ctx, headers))
  );
  return aggregateCluster({
    config: ctx.config,
    local,
    peers,
    pin: readPin(ctx.config.servers, env),
    sticky: null,
  });
}

export function defaultClusterContext(options: {
  phoneConnected: () => boolean;
  wsListening: () => boolean;
  readAuth?: ReadAuthState;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}): ClusterHttpContext {
  return {
    config: loadClusterConfig(options.env),
    phoneConnected: options.phoneConnected,
    wsListening: options.wsListening,
    readAuth: options.readAuth,
    env: options.env,
    log: options.log,
  };
}

export function extraHttpHosts(config: ClusterConfig, existing: string[]): string[] {
  const extra = clusterHostAllowlist(config.servers);
  const merged = [...existing];
  for (const host of extra) {
    if (!merged.includes(host)) merged.push(host);
  }
  return merged;
}

export function isTrustedHttpRemote(address: string | undefined): boolean {
  if (!address) return false;
  const value = stripMapped(address);
  return isLoopbackHost(value) || isTailscaleHost(value);
}

function fetchPeerStatus(
  server: ClusterServer,
  ctx: ClusterHttpContext,
  headers: Record<string, string>
): Promise<ServerStatus> {
  if (ctx.fetchPeer) {
    return ctx.fetchPeer(server, headers).catch(() =>
      placeholderPeer(server, roleFor(ctx.config.servers, server.id))
    );
  }
  const host = server.tailscaleIp || server.tailscaleName;
  return httpGetJson(
    host,
    server.httpPort,
    CLUSTER_STATUS_PATH,
    headers
  )
    .then((json) => json as unknown as ServerStatus)
    .catch(() => placeholderPeer(server, roleFor(ctx.config.servers, server.id)));
}

function httpGetJson(
  host: string,
  port: number,
  path: string,
  headers: Record<string, string>
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path,
        method: "GET",
        headers,
        timeout: PEER_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`peer HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("peer timeout"));
    });
    req.end();
  });
}

function peerHeaders(env: NodeJS.ProcessEnv, callerId: string): Record<string, string> {
  const token = env.PHONEPI_READ_TOKEN?.trim() || env.PHONEPI_WS_TOKEN?.trim() || "";
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  void callerId;
  return headers;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        const err = new Error("too large") as Error & { statusCode: number };
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Invalid JSON"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function requestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url || "/", "http://127.0.0.1").pathname;
  } catch {
    return "/";
  }
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function stripMapped(address: string): string {
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return address.slice(7);
  if (address.startsWith("[") && address.endsWith("]")) return address.slice(1, -1);
  return address;
}

export function pinTargets(config: ClusterConfig): PinTarget[] {
  return ["auto", ...(failoverOrder(config.servers) as PinTarget[])];
}
