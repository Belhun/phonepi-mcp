/**
 * Chief of Staff helper: write text-wake env names, generate the feed token
 * and HMAC secret on this machine, never print values.
 */

import { randomBytes } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import {
  TEXT_WAKE_FEED_TOKEN,
  TEXT_WAKE_HMAC_SECRET,
  parseTextWakeUrl,
} from "./text-wake-config.js";
import { CLUSTER_IDS, loadClusterConfig } from "./cluster-config.js";
import { mayStartLocalBridge } from "./texting-owner.js";

export const TEXT_WAKE_ENV_KEYS = [
  "PHONEPI_TEXT_WAKE_ENABLED",
  "PHONEPI_TEXT_WAKE_URL",
  "PHONEPI_TEXT_WAKE_KEY",
  "PHONEPI_TEXT_WAKE_HMAC_SECRET",
  "PHONEPI_TEXT_WAKE_HMAC_HEADER",
  "PHONEPI_TEXT_WAKE_FEED_TOKEN",
] as const;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type RestartUnitsFn = (opts: {
  gmessages: boolean;
}) => { ok: boolean; error?: string };

export function resolveEnvFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || os.homedir()
): string {
  if (env.PHONEPI_ENV_FILE?.trim()) return env.PHONEPI_ENV_FILE.trim();
  if (fs.existsSync("/etc/phonepi/env")) return "/etc/phonepi/env";
  return path.join(home, ".phonepi", "env");
}

export function refuseBox(
  env: NodeJS.ProcessEnv,
  allowBox: boolean,
  fileContents: string = ""
): string | null {
  if (allowBox) return null;
  const fileId = parseEnvFile(fileContents).get("PHONEPI_SERVER_ID")?.trim() || "";
  const envId = env.PHONEPI_SERVER_ID?.trim() || "";
  if (envId === "box" || fileId === "box") {
    return "text wake setup refuses PHONEPI_SERVER_ID=box (pass --allow-box only if the owner said so)";
  }
  const id = envId || fileId || "unknown";
  if (!(CLUSTER_IDS as readonly string[]).includes(id)) {
    return `text wake setup refuses PHONEPI_SERVER_ID=${id || "unknown"} (pass --allow-box only if the owner said so)`;
  }
  return null;
}

export function generateFeedToken(): string {
  return generateHexSecret();
}

export function generateHmacSecret(): string {
  return generateHexSecret();
}

function generateHexSecret(): string {
  try {
    return execFileSync("openssl", ["rand", "-hex", "32"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return randomBytes(32).toString("hex");
  }
}

export function isFeedToken(value: string): boolean {
  return /^[0-9a-f]{32,}$/i.test(value.trim());
}

export function parseEnvFile(contents: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of contents.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    map.set(key, value);
  }
  return map;
}

export function patchEnvFile(
  existing: string,
  updates: Record<string, string | undefined>
): string {
  const normalized = existing.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const hadTrailing = normalized.endsWith("\n") || normalized === "";
  const rawLines = normalized.split("\n");
  if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const pending = { ...updates };
  const out: string[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line);
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      out.push(line);
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    if (!(key in pending)) {
      out.push(line);
      continue;
    }
    const value = pending[key];
    delete pending[key];
    if (value == null || value === "") continue;
    const original = trimmed.slice(eq + 1).trim();
    const quote =
      (original.startsWith('"') && original.endsWith('"') && '"') ||
      (original.startsWith("'") && original.endsWith("'") && "'") ||
      "";
    out.push(`${key}=${quote}${value}${quote}`);
  }
  for (const [key, value] of Object.entries(pending)) {
    if (value == null || value === "") continue;
    out.push(`${key}=${value}`);
  }
  return out.join("\n") + (out.length || hadTrailing ? "\n" : "");
}

export function assertSafeEnvValue(value: string): string | null {
  if (CONTROL_CHARS.test(value)) {
    return "env value contains a control character";
  }
  return null;
}

export function atomicWriteEnvFile(file: string, contents: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  );
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function upsertEnvFile(
  file: string,
  updates: Record<string, string | undefined>
): { createdToken: boolean; unchangedToken: boolean; createdHmac: boolean } {
  const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const current = parseEnvFile(previous);
  const next = { ...updates };
  let createdToken = false;
  let unchangedToken = false;
  let createdHmac = false;
  const existingToken = current.get(TEXT_WAKE_FEED_TOKEN) ?? "";
  if (!next[TEXT_WAKE_FEED_TOKEN]) {
    if (isFeedToken(existingToken)) {
      next[TEXT_WAKE_FEED_TOKEN] = existingToken;
      unchangedToken = true;
    } else {
      next[TEXT_WAKE_FEED_TOKEN] = generateFeedToken();
      createdToken = true;
    }
  }
  const existingHmac = current.get(TEXT_WAKE_HMAC_SECRET) ?? "";
  if (!next[TEXT_WAKE_HMAC_SECRET]) {
    if (isFeedToken(existingHmac)) {
      next[TEXT_WAKE_HMAC_SECRET] = existingHmac;
    } else {
      next[TEXT_WAKE_HMAC_SECRET] = generateHmacSecret();
      createdHmac = true;
    }
  }
  for (const value of Object.values(next)) {
    if (value == null) continue;
    const bad = assertSafeEnvValue(value);
    if (bad) throw new Error(bad);
  }
  const body = patchEnvFile(previous, next);
  atomicWriteEnvFile(file, body);
  return { createdToken, unchangedToken, createdHmac };
}

export function applyTextWakeSetup(options: {
  env?: NodeJS.ProcessEnv;
  confirm: boolean;
  standby?: boolean;
  allowBox?: boolean;
  rotateFeed?: boolean;
  url?: string;
  key?: string;
  hmacSecret?: string;
  restart?: boolean;
  restartUnits?: RestartUnitsFn;
}): {
  ok: boolean;
  error?: string;
  createdToken?: boolean;
  unchangedToken?: boolean;
  createdHmac?: boolean;
  file?: string;
} {
  const env = options.env ?? process.env;
  if (!options.confirm) {
    return { ok: false, error: "need --confirm" };
  }
  const file = resolveEnvFile(env);
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const box = refuseBox(env, options.allowBox === true, existing);
  if (box) return { ok: false, error: box };
  const updates: Record<string, string | undefined> = {};
  if (options.url) {
    if (!parseTextWakeUrl(options.url)) {
      return { ok: false, error: "url rejected" };
    }
    updates.PHONEPI_TEXT_WAKE_URL = options.url;
  }
  if (options.key) {
    const bad = assertSafeEnvValue(options.key);
    if (bad) return { ok: false, error: bad };
    updates.PHONEPI_TEXT_WAKE_KEY = options.key;
  }
  if (options.hmacSecret) {
    if (!isFeedToken(options.hmacSecret)) {
      return { ok: false, error: "hmac secret rejected" };
    }
    updates.PHONEPI_TEXT_WAKE_HMAC_SECRET = options.hmacSecret;
  }
  if (options.rotateFeed) {
    updates.PHONEPI_TEXT_WAKE_FEED_TOKEN = generateFeedToken();
  }
  const preview = parseEnvFile(existing);
  const feed =
    updates.PHONEPI_TEXT_WAKE_FEED_TOKEN ||
    preview.get(TEXT_WAKE_FEED_TOKEN) ||
    "";
  let createdToken = Boolean(options.rotateFeed);
  if (!isFeedToken(feed)) {
    updates.PHONEPI_TEXT_WAKE_FEED_TOKEN = generateFeedToken();
    createdToken = true;
  }
  const hmac =
    updates.PHONEPI_TEXT_WAKE_HMAC_SECRET ||
    preview.get(TEXT_WAKE_HMAC_SECRET) ||
    "";
  let createdHmac = false;
  if (!isFeedToken(hmac)) {
    updates.PHONEPI_TEXT_WAKE_HMAC_SECRET = generateHmacSecret();
    createdHmac = true;
  }
  const nextUrl = updates.PHONEPI_TEXT_WAKE_URL || preview.get("PHONEPI_TEXT_WAKE_URL");
  const nextKey = updates.PHONEPI_TEXT_WAKE_KEY || preview.get("PHONEPI_TEXT_WAKE_KEY");
  const nextHmac =
    updates.PHONEPI_TEXT_WAKE_HMAC_SECRET || preview.get(TEXT_WAKE_HMAC_SECRET);
  const nextFeed =
    updates.PHONEPI_TEXT_WAKE_FEED_TOKEN || preview.get(TEXT_WAKE_FEED_TOKEN);
  updates.PHONEPI_TEXT_WAKE_ENABLED =
    !options.standby &&
    Boolean(parseTextWakeUrl(nextUrl)) &&
    Boolean(nextKey?.trim()) &&
    isFeedToken(nextHmac ?? "") &&
    isFeedToken(nextFeed ?? "")
      ? "1"
      : "0";
  let result: ReturnType<typeof upsertEnvFile>;
  try {
    result = upsertEnvFile(file, updates);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "env write failed",
    };
  }
  const cluster = loadClusterConfig(env);
  const owner =
    !options.standby &&
    mayStartLocalBridge(cluster.selfId, env, cluster.servers);
  if (options.restart) {
    const restart = options.restartUnits ?? tryRestartUnits;
    const restarted = restart({ gmessages: owner });
    if (!restarted.ok) {
      return { ok: false, error: restarted.error ?? "try-restart failed" };
    }
  }
  return {
    ok: true,
    file,
    createdToken: createdToken || result.createdToken,
    unchangedToken: result.unchangedToken && !createdToken,
    createdHmac: createdHmac || result.createdHmac,
  };
}

export function tryRestartUnits(opts: { gmessages: boolean }): {
  ok: boolean;
  error?: string;
} {
  const units = ["phonepi-server"];
  if (opts.gmessages) units.push("phonepi-gmessages");
  for (const unit of units) {
    const err = tryRestart(unit);
    if (err) return { ok: false, error: err };
  }
  return { ok: true };
}

function tryRestart(unit: string): string | null {
  const system = spawnSync("systemctl", ["try-restart", unit], {
    encoding: "utf8",
  });
  const user = spawnSync("systemctl", ["--user", "try-restart", unit], {
    encoding: "utf8",
  });
  if (system.status === 0 || user.status === 0) return null;
  if (unitMissing(system) && unitMissing(user)) return null;
  return `try-restart ${unit} failed`;
}

function unitMissing(res: ReturnType<typeof spawnSync>): boolean {
  if (res.error) return true;
  if (res.status === 5) return true;
  const text = `${res.stderr ?? ""} ${res.stdout ?? ""}`.toLowerCase();
  return (
    text.includes("not found") ||
    text.includes("could not be found") ||
    text.includes("not installed") ||
    text.includes("not loaded")
  );
}
