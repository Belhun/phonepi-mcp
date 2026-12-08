/**
 * Incoming-text webhook listener. Fire-and-forget. Never logs secrets or bodies.
 */

import http from "http";
import https from "https";
import fs from "fs";
import path from "path";
import { URL } from "url";
import {
  atomicAppendLine,
  atomicWriteFile,
  ensureBoxDir,
  phonepiHome,
  rotateJsonlIfNeeded,
  safeReadFile,
} from "./atomic-file.js";
import { mayStartLocalBridge } from "./texting-owner.js";
import { loadClusterConfig } from "./cluster-config.js";
import {
  BURST_CAP_MS,
  BURST_QUIET_MS,
  DEFAULT_TIMESTAMP_HEADER,
  RETRY_WAIT_MS,
  SENDER_MAX_CHARS,
  TextWakeConfig,
  TextWakeStatus,
  WAKE_CAP,
  WAKE_WINDOW_MS,
  lastFour,
  readTextWakeConfig,
  signBody,
} from "./text-wake-config.js";
import { wakeHostAllowed } from "./wake-hook.js";

export interface FeedEvent {
  messageId: string;
  conversationId: string;
  sender: string;
  receivedAt: string;
  isGroup: boolean;
  isOld: boolean;
  preview?: string | null;
}

export interface TextWakePrefs {
  groupInbound: boolean;
  updatedAt: string;
}

export interface TextWakePostResult {
  status: number;
  kind: "ok" | "clear" | "noretry" | "uncertain" | "connect";
  error?: string;
  wrote: boolean;
}

export type TextWakePoster = (req: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}) => Promise<TextWakePostResult>;

export type TextWakePhoneNotify = (status: TextWakeStatus) => void;

const PREFS_STALE_MS = 24 * 60 * 60 * 1000;
const DELIVERED_MAX = 10_000;
const DELIVERED_MS = 7 * 24 * 60 * 60 * 1000;
const CATCHUP_FLUSH_MS = 2_000;
const NORETRY = new Set([400, 401, 403, 404]);

export class TextWakeListener {
  private delivered = 0;
  private failed = 0;
  private limited = 0;
  private dropped = 0;
  private readonly inFlight = new Set<string>();
  private readonly deliveredIds = new Map<string, number>();
  private readonly bursts = new Map<string, Burst>();
  private catchup: FeedEvent[] = [];
  private catchupTimer: TimerHandle | null = null;
  private prefs: TextWakePrefs | null = null;
  private lastLiveId: string | null = null;

  private schedule(fn: () => void, ms: number): TimerHandle {
    const id = this.later(fn, ms) as { cleared?: boolean };
    return {
      clear: () => {
        if (id && typeof id === "object" && "cleared" in id) {
          id.cleared = true;
        }
        clearTimeout(id as ReturnType<typeof setTimeout>);
      },
    };
  }
  private sse: http.ClientRequest | null = null;
  private stopped = false;
  private reconnectTimer: TimerHandle | null = null;
  private reconnectMs = 2_000;
  private logged401 = false;
  private readonly wakeTimes: number[] = [];

  constructor(
    private readonly config: TextWakeConfig = readTextWakeConfig(),
    private readonly post: TextWakePoster = postTextWake,
    private readonly sleep: (ms: number) => Promise<void> = delay,
    private readonly log: (line: string) => void = defaultLog,
    private readonly now: () => number = Date.now,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly home: string = phonepiHome(),
    private readonly notifyPhone: TextWakePhoneNotify | null = null,
    private readonly later: (
      fn: () => void,
      ms: number
    ) => ReturnType<typeof setTimeout> = setTimeout
  ) {
    this.loadDelivered();
    this.loadPrefs();
    this.lastLiveId = this.loadCursor();
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  status(): TextWakeStatus {
    return {
      textWakeEnabled: this.config.enabled,
      textWakeFeedTokenConfigured: Boolean(this.config.feedToken),
      textWakeDelivered: this.delivered,
      textWakeFailed: this.failed,
      textWakeLimited: this.limited,
      textWakeDropped: this.dropped,
    };
  }

  setPrefs(groupInbound: boolean): void {
    this.prefs = {
      groupInbound: groupInbound === true,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.savePrefs();
  }

  groupInbound(): boolean | null {
    if (!this.prefs) return null;
    const age = this.now() - Date.parse(this.prefs.updatedAt);
    if (!Number.isFinite(age) || age > PREFS_STALE_MS) return null;
    return this.prefs.groupInbound;
  }

  start(): void {
    if (this.config.misconfigured) {
      this.log("text wake misconfigured");
      return;
    }
    if (!this.config.enabled || !this.config.feedToken) return;
    if (this.config.serverId === "box") return;
    this.stopped = false;
    this.openFeed();
  }

  stop(): void {
    this.stopped = true;
    this.sse?.destroy();
    this.sse = null;
    this.reconnectTimer?.clear();
    this.reconnectTimer = null;
    this.catchupTimer?.clear();
    for (const burst of this.bursts.values()) {
      burst.timer?.clear();
    }
    this.bursts.clear();
  }

  ingest(evt: FeedEvent): void {
    if (!this.canFire()) {
      this.dropped += 1;
      return;
    }
    if (!evt.messageId) {
      this.dropped += 1;
      return;
    }
    if (this.deliveredIds.has(evt.messageId) || this.inFlight.has(evt.messageId)) {
      this.dropped += 1;
      this.log("text wake skip dup");
      return;
    }
    if (evt.isGroup && this.groupInbound() !== true) {
      this.dropped += 1;
      this.log("text wake skip group");
      return;
    }
    if (evt.isOld) {
      this.catchup.push(evt);
      this.scheduleCatchup();
      return;
    }
    this.lastLiveId = evt.messageId;
    this.saveCursor(evt.messageId);
    this.addToBurst(evt);
  }

  private canFire(): boolean {
    if (!this.config.enabled || this.config.misconfigured) return false;
    if (this.config.serverId === "box") return false;
    const cluster = loadClusterConfig(this.env);
    return mayStartLocalBridge(cluster.selfId, this.env, cluster.servers);
  }

  private addToBurst(evt: FeedEvent): void {
    const key = evt.conversationId || evt.messageId;
    let burst = this.bursts.get(key);
    const now = this.now();
    if (!burst) {
      burst = {
        conversationId: evt.conversationId,
        events: [],
        firstAt: now,
        timer: null,
      };
      this.bursts.set(key, burst);
    }
    burst.events.push(evt);
    burst.timer?.clear();
    const untilCap = Math.max(0, BURST_CAP_MS - (now - burst.firstAt));
    const wait = Math.min(BURST_QUIET_MS, untilCap);
    burst.timer = this.schedule(() => {
      const ready = this.bursts.get(key);
      if (!ready) return;
      this.bursts.delete(key);
      void this.deliver(ready.events, false);
    }, wait);
  }

  private scheduleCatchup(): void {
    this.catchupTimer?.clear();
    this.catchupTimer = this.schedule(() => {
      const batch = this.catchup;
      this.catchup = [];
      this.catchupTimer = null;
      if (batch.length) void this.deliver(batch, true);
    }, CATCHUP_FLUSH_MS);
  }

  private async deliver(events: FeedEvent[], catchUp: boolean): Promise<void> {
    const unique = events.filter((evt, i, all) => {
      if (this.deliveredIds.has(evt.messageId) || this.inFlight.has(evt.messageId)) {
        return false;
      }
      return all.findIndex((x) => x.messageId === evt.messageId) === i;
    });
    if (!unique.length) return;
    for (const evt of unique) this.inFlight.add(evt.messageId);
    const url = this.config.url;
    const key = this.config.key;
    const hmac = this.config.hmacSecret;
    if (!url || !key || !hmac) {
      this.log("text wake misconfigured");
      this.release(unique.map((e) => e.messageId), false);
      return;
    }
    if (!this.admitWake()) {
      this.log("text wake limited");
      this.finishFail(true, unique);
      return;
    }
    const payload = this.payload(unique, catchUp);
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
      [this.config.hmacHeader]: signBody(hmac, body),
      [DEFAULT_TIMESTAMP_HEADER]: String(payload.ts),
    };
    let lastStatus = "none";
    let lastKind: TextWakePostResult["kind"] = "connect";
    const startedAt = this.now();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const tryStarted = this.now();
      try {
        const result = await this.post({
          url,
          headers,
          body,
          timeoutMs: this.config.timeoutMs,
        });
        lastStatus = String(result.status || result.kind);
        lastKind = result.kind;
        const elapsed = this.now() - tryStarted;
        if (result.kind === "ok") {
          this.markDelivered(unique.map((e) => e.messageId));
          this.delivered += 1;
          this.log("text wake ok");
          this.pushPhone();
          return;
        }
        this.writeError({
          ts: new Date(this.now()).toISOString(),
          messageId: payload.messageId,
          messageIds: payload.messageIds,
          conversationId: payload.conversationId,
          serverId: this.config.serverId,
          catchUp,
          try: attempt,
          attempts: attempt,
          lastStatus,
          error: errorClass(result),
          startedAt: new Date(startedAt).toISOString(),
          elapsedMs: elapsed,
        });
        this.log(
          `text wake FAILED messageId=${payload.messageId} lastStatus=${lastStatus} try=${attempt}`
        );
        if (result.kind === "noretry" || result.kind === "uncertain") {
          this.finishFail(false, unique);
          return;
        }
      } catch {
        lastKind = "connect";
        lastStatus = "connect";
        this.writeError({
          ts: new Date(this.now()).toISOString(),
          messageId: payload.messageId,
          messageIds: payload.messageIds,
          conversationId: payload.conversationId,
          serverId: this.config.serverId,
          catchUp,
          try: attempt,
          attempts: attempt,
          lastStatus: "connect",
          error: "connect",
          startedAt: new Date(startedAt).toISOString(),
          elapsedMs: this.now() - tryStarted,
        });
        this.log(
          `text wake FAILED messageId=${payload.messageId} lastStatus=connect try=${attempt}`
        );
      }
      if (attempt < 3 && (lastKind === "clear" || lastKind === "connect")) {
        await this.sleep(RETRY_WAIT_MS[attempt - 1] ?? 60_000);
      } else if (attempt < 3) {
        this.finishFail(false, unique);
        return;
      }
    }
    this.finishFail(lastStatus === "429", unique);
  }

  private payload(events: FeedEvent[], catchUp: boolean) {
    const messageIds = events.map((e) => e.messageId);
    const last = events[events.length - 1];
    const convs = new Set(events.map((e) => e.conversationId).filter(Boolean));
    const conversationId =
      catchUp && convs.size > 1 ? null : last.conversationId || null;
    return {
      event: "text_received" as const,
      messageId: messageIds[0],
      messageIds,
      conversationId,
      sender: safeSender(last.sender),
      receivedAt: last.receivedAt || new Date(this.now()).toISOString(),
      serverId: this.config.serverId,
      preview: this.config.preview
        ? clipPreview(
            last.preview || "",
            this.config.previewChars
          ) || null
        : null,
      catchUp,
      untrusted: true as const,
      ts: Math.floor(this.now() / 1000),
    };
  }

  private admitWake(): boolean {
    const now = this.now();
    while (this.wakeTimes.length && now - this.wakeTimes[0] > WAKE_WINDOW_MS) {
      this.wakeTimes.shift();
    }
    if (this.wakeTimes.length >= WAKE_CAP) return false;
    this.wakeTimes.push(now);
    return true;
  }

  private finishFail(limited: boolean, events: FeedEvent[]): void {
    if (limited) this.limited += 1;
    else this.failed += 1;
    this.release(events.map((e) => e.messageId), true);
    this.pushPhone();
  }

  private release(ids: string[], remember: boolean): void {
    for (const id of ids) this.inFlight.delete(id);
    if (remember) this.markDelivered(ids);
  }

  private markDelivered(ids: string[]): void {
    const ts = this.now();
    for (const id of ids) {
      this.inFlight.delete(id);
      this.deliveredIds.set(id, ts);
    }
    this.pruneDelivered(ts);
    this.saveDelivered();
  }

  private pruneDelivered(now: number): void {
    for (const [id, ts] of this.deliveredIds) {
      if (now - ts > DELIVERED_MS) this.deliveredIds.delete(id);
    }
    while (this.deliveredIds.size > DELIVERED_MAX) {
      const first = this.deliveredIds.keys().next().value;
      if (!first) break;
      this.deliveredIds.delete(first);
    }
  }

  private dir(): string {
    const dir = path.join(this.home, "text-wake");
    ensureBoxDir(dir);
    return dir;
  }

  private loadDelivered(): void {
    try {
      const raw = safeReadFile(path.join(this.dir(), "delivered.json"));
      if (!raw) return;
      const parsed = JSON.parse(raw) as { ids?: Record<string, number> };
      if (parsed.ids && typeof parsed.ids === "object") {
        for (const [id, ts] of Object.entries(parsed.ids)) {
          if (typeof ts === "number") this.deliveredIds.set(id, ts);
        }
      }
    } catch {
      // ignore
    }
  }

  private saveDelivered(): void {
    const ids: Record<string, number> = {};
    for (const [id, ts] of this.deliveredIds) ids[id] = ts;
    atomicWriteFile(path.join(this.dir(), "delivered.json"), JSON.stringify({ ids }));
  }

  private loadPrefs(): void {
    try {
      const raw = safeReadFile(path.join(this.dir(), "prefs.json"));
      if (!raw) return;
      const parsed = JSON.parse(raw) as TextWakePrefs;
      if (typeof parsed.groupInbound === "boolean" && typeof parsed.updatedAt === "string") {
        this.prefs = parsed;
      }
    } catch {
      // ignore
    }
  }

  private savePrefs(): void {
    if (!this.prefs) return;
    atomicWriteFile(path.join(this.dir(), "prefs.json"), JSON.stringify(this.prefs));
  }

  private loadCursor(): string | null {
    try {
      const raw = safeReadFile(path.join(this.dir(), "cursor.json"));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { lastLiveId?: string };
      return typeof parsed.lastLiveId === "string" ? parsed.lastLiveId : null;
    } catch {
      return null;
    }
  }

  private saveCursor(id: string): void {
    atomicWriteFile(
      path.join(this.dir(), "cursor.json"),
      JSON.stringify({ lastLiveId: id })
    );
  }

  private writeError(row: Record<string, unknown>): void {
    const file = path.join(this.dir(), "errors.jsonl");
    rotateJsonlIfNeeded(file);
    atomicAppendLine(file, JSON.stringify(row));
  }

  private pushPhone(): void {
    try {
      this.notifyPhone?.(this.status());
    } catch {
      // ignore
    }
  }

  private openFeed(): void {
    if (this.stopped || !this.config.feedToken) return;
    const parsed = new URL(this.config.feedUrl);
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      Authorization: `Bearer ${this.config.feedToken}`,
      Host: "127.0.0.1",
    };
    if (this.lastLiveId) headers["Last-Event-ID"] = this.lastLiveId;
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "GET",
        headers,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          if (res.statusCode === 401 && !this.logged401) {
            this.log("text wake feed unauthorized");
            this.logged401 = true;
          }
          this.scheduleReconnect();
          return;
        }
        this.reconnectMs = 2_000;
        this.logged401 = false;
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          const parts = buf.split("\n\n");
          buf = parts.pop() ?? "";
          for (const block of parts) this.handleSseBlock(block);
        });
        res.on("end", () => this.scheduleReconnect());
        res.on("error", () => this.scheduleReconnect());
      }
    );
    req.on("error", () => this.scheduleReconnect());
    req.end();
    this.sse = req;
  }

  private handleSseBlock(block: string): void {
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as FeedEvent;
      if (parsed && typeof parsed.messageId === "string") {
        this.ingest({
          messageId: parsed.messageId,
          conversationId: String(parsed.conversationId || ""),
          sender: String(parsed.sender || "unknown"),
          receivedAt: String(parsed.receivedAt || ""),
          isGroup: parsed.isGroup === true,
          isOld: parsed.isOld === true,
          preview: typeof parsed.preview === "string" ? parsed.preview : null,
        });
      }
    } catch {
      // ignore malformed
    }
  }

  private scheduleReconnect(): void {
    this.sse = null;
    if (this.stopped) return;
    const wait = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, 60_000);
    this.reconnectTimer = this.schedule(() => this.openFeed(), wait);
  }
}

interface TimerHandle {
  clear: () => void;
}

interface Burst {
  conversationId: string;
  events: FeedEvent[];
  firstAt: number;
  timer: TimerHandle | null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeSender(raw: string | undefined): string {
  const stripped = [...(raw || "")]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .trim();
  if (!stripped) return "unknown";
  const clipped =
    [...stripped].slice(0, SENDER_MAX_CHARS).join("").trim() || "unknown";
  if (/^\+?\d[\d\s().-]{6,}$/.test(clipped)) return lastFour(clipped);
  return clipped;
}

function clipPreview(text: string, n: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  if (one.length <= n) return one;
  return one.slice(0, n);
}

function errorClass(result: TextWakePostResult): string {
  if (result.kind === "ok") return "ok";
  if (result.status === 429) return "limited";
  if (result.status >= 500) return "http_5xx";
  if (result.status >= 400) return "http_4xx";
  if (result.kind === "uncertain" || result.error === "timeout") return "timeout";
  if (result.kind === "connect") return "connect";
  return result.kind;
}

function defaultLog(line: string): void {
  console.error(line);
}

export function postTextWake(req: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}): Promise<TextWakePostResult> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      resolve({ status: 0, kind: "noretry", error: "bad url", wrote: false });
      return;
    }
    if (!wakeHostAllowed(parsed) || parsed.username || parsed.password) {
      resolve({ status: 0, kind: "noretry", error: "url rejected", wrote: false });
      return;
    }
    const lib = parsed.protocol === "https:" ? https : http;
    const headers = {
      ...req.headers,
      "Content-Length": String(Buffer.byteLength(req.body)),
    };
    let wrote = false;
    let settled = false;
    const finish = (result: TextWakePostResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers,
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        finish(classifyStatus(status, wrote));
      }
    );
    request.setTimeout(req.timeoutMs, () => {
      request.destroy();
      finish({
        status: 0,
        kind: wrote ? "uncertain" : "connect",
        error: "timeout",
        wrote,
      });
    });
    request.on("error", (err) => {
      request.destroy();
      finish({
        status: 0,
        kind: wrote ? "uncertain" : "connect",
        error: err.message,
        wrote,
      });
    });
    request.write(req.body, () => {
      wrote = true;
    });
    request.end();
  });
}

function classifyStatus(status: number, wrote: boolean): TextWakePostResult {
  if (status >= 200 && status < 300) {
    return { status, kind: "ok", wrote };
  }
  if (NORETRY.has(status)) {
    return { status, kind: "noretry", wrote };
  }
  if (status === 429 || status >= 500) {
    return { status, kind: "clear", wrote };
  }
  return { status, kind: wrote ? "uncertain" : "connect", wrote };
}

export function textWakeDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(phonepiHome(env), "text-wake");
}

export function readTextWakeErrorLog(env: NodeJS.ProcessEnv = process.env): string {
  const file = path.join(textWakeDir(env), "errors.jsonl");
  if (!fs.existsSync(file)) return "";
  return safeReadFile(file);
}
