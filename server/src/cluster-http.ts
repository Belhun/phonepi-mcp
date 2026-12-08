/**
 * Authenticated cluster status and control on the loopback HTTP API.
 * GET /api/status, GET /api/cluster, POST /api/cluster/{pin,promote,demote,texting-owner}.
 * Destructive POSTs need confirm: true and an admin token (WS only if admin is unset). Never logs tokens.
 */

import http from "http";
import type { IncomingMessage, ServerResponse } from "http";
import path from "path";
import {
  ClusterConfig,
  ClusterServer,
  PinTarget,
  TextingOwnerRecord,
  failoverOrder,
  loadClusterConfig,
  ownHostAllowlist,
  parsePinTarget,
  readPin,
  readTextingOwner,
  readTextingOwnerRecord,
  roleFor,
  writePin,
} from "./cluster-config.js";
import {
  ClusterSnapshot,
  ServerStatus,
  aggregateCluster,
  localStatus,
  parsePeerStatus,
  placeholderPeer,
  snapshotForCompat,
} from "./cluster-status.js";
import {
  PAIR_HINT,
  applyLocalTextingOwner,
  inspectBridgeAsync,
  reconcileOwnerRecord,
  requireConfirm,
} from "./texting-owner.js";
import {
  loadReadAuth,
  matchReadBot,
  readTokenFromHttpRequest,
  type ReadAuthState,
} from "./read-auth.js";
import {
  MIN_WS_TOKEN_CHARS,
  tokenFromHttpHeaders,
  tokenMatches,
  wsTokenFromEnv,
} from "./ws-token.js";
import { tokenContainsWeakMarker } from "./weak-token.js";
import { isLoopbackHost, isTailscaleHost } from "./bind-host.js";
import {
  atomicAppendLine,
  resolveBoxDir,
  rotateJsonlIfNeeded,
} from "./atomic-file.js";

export const CLUSTER_STATUS_PATH = "/api/status";
export const CLUSTER_PATH = "/api/cluster";
export const CLUSTER_FAILOVER_PATH = "/api/failover";
export const PHONEPI_CLUSTER_STATUS_PATH = "/phonepi/cluster-status";
export const CLUSTER_ADMIN_TOKEN_ENV = "PHONEPI_CLUSTER_ADMIN_TOKEN";
export const CLUSTER_STATUS_TOKEN_ENV = "PHONEPI_CLUSTER_STATUS_TOKEN";
export const CLUSTER_CONTROL_COOLDOWN_MS = 2000;
export const PEER_STATUS_MAX_BYTES = 65_536;

export interface PeerPushResult {
  id: string;
  status: number;
  error?: string;
}

const MAX_BODY = 64_000;
const PEER_TIMEOUT_MS = 3000;

const controlLastMs = new Map<string, number>();

export interface ClusterHttpContext {
  config: ClusterConfig;
  phoneConnected: () => boolean;
  wsListening: () => boolean;
  readAuth?: ReadAuthState;
  env?: NodeJS.ProcessEnv;
  fetchPeer?: (server: ClusterServer, headers: Record<string, string>) => Promise<ServerStatus>;
  postPeer?: (
    server: ClusterServer,
    path: string,
    body: Record<string, unknown>,
    headers: Record<string, string>
  ) => Promise<{ status: number }>;
  log?: (line: string) => void;
  nowMs?: () => number;
  textWakeGroupInbound?: () => boolean | null;
  textWakeFailed?: () => number;
  textWakeLimited?: () => number;
}

export function isClusterPath(pathname: string): boolean {
  return isClusterGetPath(pathname) || isClusterControlPath(pathname);
}

export function isClusterGetPath(pathname: string): boolean {
  return (
    pathname === CLUSTER_STATUS_PATH ||
    pathname === CLUSTER_PATH ||
    pathname === CLUSTER_FAILOVER_PATH ||
    pathname === PHONEPI_CLUSTER_STATUS_PATH
  );
}

export function isClusterControlPath(pathname: string): boolean {
  return (
    pathname === `${CLUSTER_PATH}/pin` ||
    pathname === `${CLUSTER_PATH}/promote` ||
    pathname === `${CLUSTER_PATH}/demote` ||
    pathname === `${CLUSTER_PATH}/texting-owner`
  );
}

export function clusterTokenFromHeaders(req: IncomingMessage): string | null {
  return readTokenFromHttpRequest(req) || tokenFromHttpHeaders(req.headers);
}

export function parseClusterSecret(
  raw: string | undefined | null
): { ok: true; token: string } | { ok: false; reason: "missing" | "weak" } {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { ok: false, reason: "missing" };
  if (trimmed.length < MIN_WS_TOKEN_CHARS || tokenContainsWeakMarker(trimmed)) {
    return { ok: false, reason: "weak" };
  }
  return { ok: true, token: trimmed };
}

const CLUSTER_SECRET_KEYS = [
  CLUSTER_ADMIN_TOKEN_ENV,
  CLUSTER_STATUS_TOKEN_ENV,
  `${CLUSTER_STATUS_TOKEN_ENV}_HP`,
  `${CLUSTER_STATUS_TOKEN_ENV}_DELL`,
  `${CLUSTER_STATUS_TOKEN_ENV}_BOX`,
] as const;

export function warnClusterSecrets(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = console.error
): void {
  for (const key of CLUSTER_SECRET_KEYS) {
    const parsed = parseClusterSecret(env[key]);
    if (parsed.ok || parsed.reason === "missing") continue;
    log(`${key} is too short or looks like a placeholder`);
  }
}

export function requireClusterSecrets(
  env: NodeJS.ProcessEnv = process.env
): { ok: true } | { ok: false; message: string } {
  for (const key of CLUSTER_SECRET_KEYS) {
    const parsed = parseClusterSecret(env[key]);
    if (parsed.ok || parsed.reason === "missing") continue;
    return {
      ok: false,
      message: `${key} must be at least ${MIN_WS_TOKEN_CHARS} characters and not a placeholder`,
    };
  }
  return { ok: true };
}

export function authorizeClusterRequest(
  req: IncomingMessage,
  options: {
    readAuth?: ReadAuthState;
    env?: NodeJS.ProcessEnv;
    write?: boolean;
    replica?: boolean;
  }
): { ok: true; callerId: string } | { ok: false; status: number; text: string } {
  const env = options.env ?? process.env;
  const state = options.readAuth ?? loadReadAuth(env);
  const provided = clusterTokenFromHeaders(req);
  if (!provided) {
    return { ok: false, status: 401, text: "Missing or invalid cluster token" };
  }

  const adminRaw = env[CLUSTER_ADMIN_TOKEN_ENV];
  const adminParsed = parseClusterSecret(adminRaw);
  const statusParsed = parseClusterSecret(env[CLUSTER_STATUS_TOKEN_ENV]);
  const ws = wsTokenFromEnv(env);
  const adminOk = adminParsed.ok && tokenMatches(adminParsed.token, provided);
  const wsOk = Boolean(ws && tokenMatches(ws, provided));
  const statusOk = statusParsed.ok && tokenMatches(statusParsed.token, provided);
  const bot = matchReadBot(state, provided);
  const adminSet = Boolean(adminRaw?.trim());

  if (options.write) {
    if (adminOk) return { ok: true, callerId: "admin" };
    if (options.replica && statusOk) return { ok: true, callerId: "status" };
    if (adminSet) {
      if (bot || statusOk || wsOk) {
        return { ok: false, status: 403, text: "Read token cannot change cluster control" };
      }
      return { ok: false, status: 401, text: "Missing or invalid cluster token" };
    }
    if (wsOk) return { ok: true, callerId: "ws" };
    if (bot || statusOk) {
      return { ok: false, status: 403, text: "Read token cannot change cluster control" };
    }
    return { ok: false, status: 401, text: "Missing or invalid cluster token" };
  }

  if (bot) return { ok: true, callerId: bot.id };
  if (statusOk) return { ok: true, callerId: "status" };
  if (adminOk) return { ok: true, callerId: "admin" };
  if (wsOk) return { ok: true, callerId: "ws" };
  return { ok: false, status: 401, text: "Missing or invalid cluster token" };
}

export function resetClusterControlCooldownForTests(): void {
  controlLastMs.clear();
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

  const write = isClusterControlPath(pathname);
  const replicaPath = pathname === `${CLUSTER_PATH}/texting-owner`;
  const auth = authorizeClusterRequest(req, { ...ctx, write, replica: replicaPath });
  if (!auth.ok) {
    if (write) {
      auditControl({
        action: pathname.slice(CLUSTER_PATH.length + 1) || pathname,
        callerId: "unknown",
        target: "",
        status: auth.status,
        env: envFor(ctx),
        now: ctx.nowMs?.() ?? Date.now(),
      });
    }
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

  if (!ctx.config.selfId) {
    sendJson(res, 503, {
      text: "PHONEPI_SERVER_ID is required",
      isError: true,
    });
    return true;
  }

  const now = ctx.nowMs?.() ?? Date.now();
  if (!allowControl(auth.callerId, now, envFor(ctx))) {
    auditControl({
      action: pathname.slice(CLUSTER_PATH.length + 1) || pathname,
      callerId: auth.callerId,
      target: "",
      status: 429,
      env: envFor(ctx),
      now,
    });
    sendJson(res, 429, { text: "Too many cluster control requests", isError: true });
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
    auditControl({ action: pathname.slice(CLUSTER_PATH.length + 1), callerId: auth.callerId, target, status: 200, env, now });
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
    auditControl({ action: "demote", callerId: auth.callerId, target, status: 200, env, now });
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
    const incoming = parseIncomingEpoch(body, target);
    if (auth.callerId === "status" && !incoming) {
      sendJson(res, 403, {
        text: "Read token cannot change cluster control",
        isError: true,
      });
      return true;
    }
    const local = await buildLocalStatus(ctx);
    const snapshot = await buildSnapshot(ctx, auth.callerId);
    const peers = snapshot.servers.filter((server) => server.id !== ctx.config.selfId);
    const unreachable = peers.filter((server) => server.error === "unreachable");
    const force = body.force === true;
    if (!incoming && unreachable.length > 0 && !force) {
      auditControl({
        action: "texting-owner",
        callerId: auth.callerId,
        target,
        status: 409,
        env,
        now,
      });
      sendJson(res, 409, {
        ok: false,
        text: "peers unreachable",
        isError: true,
        peers: unreachable.map((server) => ({ id: server.id, error: server.error })),
        pairHint: PAIR_HINT,
      });
      return true;
    }
    const peerEpochs = peers
      .filter((server) => server.error !== "unreachable")
      .map((server) => Number(server.textingEpoch))
      .filter((epoch) => Number.isInteger(epoch) && epoch >= 0);
    const localRecord = readTextingOwnerRecord(ctx.config.servers, env);
    const reconciled = reconcileOwnerRecord(localRecord, peers);
    const running = snapshot.servers
      .filter((server) => server.bridge.connected || server.bridge.enabled)
      .map((server) => server.id);
    const result = await applyLocalTextingOwner({
      target,
      config: ctx.config,
      running,
      confirm: true,
      env,
      inspect: () => local.bridge,
      incoming,
      peerEpochs,
      reconciled,
    });
    if (!result.ok) {
      auditControl({
        action: "texting-owner",
        callerId: auth.callerId,
        target,
        status: result.status,
        env,
        now,
      });
      sendJson(res, result.status, {
        ok: false,
        text: result.error || "texting owner transfer failed",
        isError: true,
        pairHint: PAIR_HINT,
      });
      return true;
    }
    let peerResults: PeerPushResult[] = [];
    if (!incoming && result.record) {
      peerResults = await pushOwnerToPeers(ctx, result.record);
    }
    const pushFailed = peerResults.some(
      (row) => row.status !== 200 && row.status !== 409
    );
    const status = pushFailed && !force ? 207 : 200;
    auditControl({
      action: "texting-owner",
      callerId: auth.callerId,
      target,
      status,
      env,
      now,
    });
    ctx.log?.(`cluster texting-owner -> ${target} caller=${auth.callerId}`);
    sendJson(res, status, {
      ok: status === 200,
      textingOwner: target,
      textingEpoch: result.record?.epoch ?? 0,
      plan: result.plan,
      pairHint: result.pairHint,
      peers: peerResults,
      servers: (await buildSnapshot(ctx, auth.callerId)).servers,
    });
    return true;
  }

  return false;
}

export async function buildLocalStatus(ctx: ClusterHttpContext): Promise<ServerStatus> {
  const env = ctx.env ?? process.env;
  const bridge = await inspectBridgeAsync(env);
  const record = readTextingOwnerRecord(ctx.config.servers, env);
  if (record?.owner === ctx.config.selfId) bridge.enabled = true;
  return localStatus({
    config: ctx.config,
    phoneConnected: ctx.phoneConnected(),
    wsListening: ctx.wsListening(),
    bridge,
    pin: readPin(ctx.config.servers, env),
    textingOwner: record?.owner ?? null,
    textingEpoch: record?.epoch ?? 0,
    textWakeGroupInbound: ctx.textWakeGroupInbound?.() ?? null,
    textWakeFailed: ctx.textWakeFailed?.() ?? 0,
    textWakeLimited: ctx.textWakeLimited?.() ?? 0,
  });
}

export async function buildSnapshot(
  ctx: ClusterHttpContext,
  callerId: string
): Promise<ClusterSnapshot> {
  const env = ctx.env ?? process.env;
  const local = await buildLocalStatus(ctx);
  const peers = await Promise.all(
    ctx.config.servers
      .filter((server) => server.id !== ctx.config.selfId)
      .map((server) => fetchPeerStatus(server, ctx, statusHeaders(env, server.id)))
  );
  void callerId;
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
  const extra = ownHostAllowlist(config);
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
  const fallback = placeholderPeer(server, roleFor(ctx.config.servers, server.id));
  if (ctx.fetchPeer) {
    return ctx.fetchPeer(server, headers)
      .then((row) => parsePeerStatus(row, server, ctx.config.servers) ?? fallback)
      .catch(() => fallback);
  }
  const host = server.tailscaleIp || server.tailscaleName;
  return httpGetJson(host, server.httpPort, CLUSTER_STATUS_PATH, headers)
    .then((json) => parsePeerStatus(json, server, ctx.config.servers) ?? fallback)
    .catch(() => fallback);
}

async function pushOwnerToPeers(
  ctx: ClusterHttpContext,
  record: TextingOwnerRecord
): Promise<PeerPushResult[]> {
  const env = ctx.env ?? process.env;
  const body = { target: record.owner, epoch: record.epoch, confirm: true };
  return Promise.all(
    ctx.config.servers
      .filter((server) => server.id !== ctx.config.selfId)
      .map(async (server) => {
        const headers = statusHeaders(env, server.id);
        if (!headers.Authorization) {
          return { id: server.id, status: 0, error: "no status token" };
        }
        try {
          if (ctx.postPeer) {
            const posted = await ctx.postPeer(
              server,
              `${CLUSTER_PATH}/texting-owner`,
              body,
              headers
            );
            return { id: server.id, status: posted.status };
          }
          const host = server.tailscaleIp || server.tailscaleName;
          const posted = await httpPostJson(
            host,
            server.httpPort,
            `${CLUSTER_PATH}/texting-owner`,
            body,
            headers
          );
          return { id: server.id, status: posted.status };
        } catch {
          return { id: server.id, status: 0, error: "unreachable" };
        }
      })
  );
}

function httpGetJson(
  host: string,
  port: number,
  pathName: string,
  headers: Record<string, string>
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path: pathName,
        method: "GET",
        headers,
        timeout: PEER_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += (chunk as Buffer).length;
          if (size > PEER_STATUS_MAX_BYTES) {
            req.destroy();
            reject(new Error("peer response too large"));
            return;
          }
          chunks.push(chunk as Buffer);
        });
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

function httpPostJson(
  host: string,
  port: number,
  pathName: string,
  body: Record<string, unknown>,
  headers: Record<string, string>
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host,
        port,
        path: pathName,
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: PEER_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("peer timeout"));
    });
    req.end(payload);
  });
}

function statusHeaders(env: NodeJS.ProcessEnv, peerId: string): Record<string, string> {
  const specific = parseClusterSecret(
    env[`${CLUSTER_STATUS_TOKEN_ENV}_${peerId.toUpperCase()}`]
  );
  const shared = parseClusterSecret(env[CLUSTER_STATUS_TOKEN_ENV]);
  const token = specific.ok ? specific.token : shared.ok ? shared.token : "";
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function parseIncomingEpoch(
  body: Record<string, unknown>,
  target: string
): TextingOwnerRecord | null {
  if (body.epoch == null) return null;
  const epoch = Number(body.epoch);
  if (!Number.isInteger(epoch) || epoch < 0) return null;
  return { owner: target, epoch };
}

function envFor(ctx: ClusterHttpContext): NodeJS.ProcessEnv {
  return ctx.env ?? process.env;
}

function allowControl(callerId: string, now: number, env: NodeJS.ProcessEnv): boolean {
  const configured = Number(env.PHONEPI_CLUSTER_CONTROL_COOLDOWN_MS);
  const cooldown =
    Number.isFinite(configured) && configured >= 0
      ? configured
      : CLUSTER_CONTROL_COOLDOWN_MS;
  if (cooldown === 0) return true;
  const last = controlLastMs.get(callerId) ?? 0;
  if (now - last < cooldown) return false;
  controlLastMs.set(callerId, now);
  return true;
}

function auditControl(options: {
  action: string;
  callerId: string;
  target: string;
  status: number;
  env: NodeJS.ProcessEnv;
  now: number;
}): void {
  try {
    const dir = resolveBoxDir("PHONEPI_AUDIT_DIR", "audit", options.env);
    const file = path.join(dir, "cluster.jsonl");
    rotateJsonlIfNeeded(file);
    atomicAppendLine(
      file,
      JSON.stringify({
        ts: options.now,
        caller: options.callerId,
        action: options.action,
        target: options.target,
        status: options.status,
      })
    );
  } catch {
    // best-effort
  }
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
