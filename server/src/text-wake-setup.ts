/**
 * Chief of Staff helper: write text-wake env names, generate the feed token
 * on this machine, never print values.
 */

import { randomBytes } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import { TEXT_WAKE_FEED_TOKEN } from "./text-wake-config.js";

export const TEXT_WAKE_ENV_KEYS = [
  "PHONEPI_TEXT_WAKE_ENABLED",
  "PHONEPI_TEXT_WAKE_URL",
  "PHONEPI_TEXT_WAKE_KEY",
  "PHONEPI_TEXT_WAKE_HMAC_SECRET",
  "PHONEPI_TEXT_WAKE_HMAC_HEADER",
  "PHONEPI_TEXT_WAKE_FEED_TOKEN",
] as const;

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
  allowBox: boolean
): string | null {
  if (env.PHONEPI_SERVER_ID?.trim() === "box" && !allowBox) {
    return "text wake setup refuses PHONEPI_SERVER_ID=box (pass --allow-box only if the owner said so)";
  }
  return null;
}

export function generateFeedToken(): string {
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
  for (const line of contents.split("\n")) {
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

export function serializeEnvFile(
  existing: string,
  updates: Record<string, string | undefined>
): string {
  const map = parseEnvFile(existing);
  for (const [key, value] of Object.entries(updates)) {
    if (value == null || value === "") map.delete(key);
    else map.set(key, value);
  }
  const keys = [...map.keys()];
  return keys.map((key) => `${key}=${map.get(key)}`).join("\n") + (keys.length ? "\n" : "");
}

export function upsertEnvFile(
  file: string,
  updates: Record<string, string | undefined>
): { createdToken: boolean; unchangedToken: boolean } {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const current = parseEnvFile(previous);
  let createdToken = false;
  let unchangedToken = false;
  const next = { ...updates };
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
  const body = serializeEnvFile(previous, next);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return { createdToken, unchangedToken };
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
}): { ok: boolean; error?: string; createdToken?: boolean; unchangedToken?: boolean; file?: string } {
  const env = options.env ?? process.env;
  if (!options.confirm) {
    return { ok: false, error: "need --confirm" };
  }
  const box = refuseBox(env, options.allowBox === true);
  if (box) return { ok: false, error: box };
  const file = resolveEnvFile(env);
  const updates: Record<string, string | undefined> = {};
  if (options.url) updates.PHONEPI_TEXT_WAKE_URL = options.url;
  if (options.key) updates.PHONEPI_TEXT_WAKE_KEY = options.key;
  if (options.hmacSecret) updates.PHONEPI_TEXT_WAKE_HMAC_SECRET = options.hmacSecret;
  if (options.rotateFeed) {
    updates.PHONEPI_TEXT_WAKE_FEED_TOKEN = generateFeedToken();
  }
  const preview = parseEnvFile(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  const hasUrl = Boolean(options.url || preview.get("PHONEPI_TEXT_WAKE_URL"));
  const hasKey = Boolean(options.key || preview.get("PHONEPI_TEXT_WAKE_KEY"));
  updates.PHONEPI_TEXT_WAKE_ENABLED = options.standby || !hasUrl || !hasKey ? "0" : "1";
  const result = upsertEnvFile(file, updates);
  if (options.restart) restartUnits();
  return {
    ok: true,
    file,
    createdToken: result.createdToken || Boolean(options.rotateFeed),
    unchangedToken: result.unchangedToken && !options.rotateFeed,
  };
}

function restartUnits(): void {
  for (const unit of ["phonepi-server", "phonepi-gmessages"]) {
    spawnSync("systemctl", ["restart", unit], { stdio: "ignore" });
    spawnSync("systemctl", ["--user", "restart", unit], { stdio: "ignore" });
  }
}
