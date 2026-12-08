/**
 * Incoming-text webhook config. Never log URL, keys, or the feed token.
 */

import { createHmac } from "crypto";
import { wakeHostAllowed } from "./wake-hook.js";

export const TEXT_WAKE_ENABLED = "PHONEPI_TEXT_WAKE_ENABLED";
export const TEXT_WAKE_URL = "PHONEPI_TEXT_WAKE_URL";
export const TEXT_WAKE_KEY = "PHONEPI_TEXT_WAKE_KEY";
export const TEXT_WAKE_HMAC_SECRET = "PHONEPI_TEXT_WAKE_HMAC_SECRET";
export const TEXT_WAKE_HMAC_HEADER = "PHONEPI_TEXT_WAKE_HMAC_HEADER";
export const TEXT_WAKE_FEED_TOKEN = "PHONEPI_TEXT_WAKE_FEED_TOKEN";
export const TEXT_WAKE_TIMEOUT_MS = "PHONEPI_TEXT_WAKE_TIMEOUT_MS";
export const TEXT_WAKE_PREVIEW = "PHONEPI_TEXT_WAKE_PREVIEW";
export const TEXT_WAKE_PREVIEW_CHARS = "PHONEPI_TEXT_WAKE_PREVIEW_CHARS";

export const DEFAULT_HMAC_HEADER = "X-PhonePi-Text-Wake-Signature";
export const DEFAULT_TIMESTAMP_HEADER = "X-PhonePi-Text-Wake-Timestamp";
export const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_FEED_URL = "http://127.0.0.1:11042/api/events";
export const BURST_QUIET_MS = 3_000;
export const BURST_CAP_MS = 30_000;
export const RETRY_WAIT_MS = [10_000, 60_000] as const;
export const WAKE_CAP = 30;
export const WAKE_WINDOW_MS = 10 * 60 * 1000;
export const SENDER_MAX_CHARS = 64;

export interface TextWakeConfig {
  enabled: boolean;
  url: string | null;
  key: string | null;
  hmacSecret: string | null;
  hmacHeader: string;
  feedToken: string | null;
  feedUrl: string;
  timeoutMs: number;
  preview: boolean;
  previewChars: number;
  serverId: string;
  misconfigured: boolean;
}

export interface TextWakeStatus {
  textWakeEnabled: boolean;
  textWakeFeedTokenConfigured: boolean;
  textWakeDelivered: number;
  textWakeFailed: number;
  textWakeLimited: number;
  textWakeDropped: number;
}

const PLACEHOLDER = /placeholder|changeme|example|secret-at-least/i;

export function readTextWakeConfig(
  env: NodeJS.ProcessEnv = process.env
): TextWakeConfig {
  const enabled = env[TEXT_WAKE_ENABLED]?.trim() === "1";
  const url = parseWakeUrl(env[TEXT_WAKE_URL]);
  const key = nonempty(env[TEXT_WAKE_KEY]);
  const hmacSecret = hexSecret(env[TEXT_WAKE_HMAC_SECRET]);
  const feedToken = hexSecret(env[TEXT_WAKE_FEED_TOKEN]);
  const hmacHeader = hmacHeaderName(env[TEXT_WAKE_HMAC_HEADER]);
  const timeoutMs = clampInt(env[TEXT_WAKE_TIMEOUT_MS], DEFAULT_TIMEOUT_MS, 500, 15_000);
  const preview = env[TEXT_WAKE_PREVIEW]?.trim() === "1";
  const previewChars = clampInt(env[TEXT_WAKE_PREVIEW_CHARS], 80, 16, 160);
  const serverId = nonempty(env.PHONEPI_SERVER_ID) ?? "unknown";
  const misconfigured =
    enabled && (!url || !key || !hmacSecret || !feedToken);
  return {
    enabled: enabled && !misconfigured && url != null,
    url,
    key,
    hmacSecret,
    hmacHeader,
    feedToken,
    feedUrl: DEFAULT_FEED_URL,
    timeoutMs,
    preview,
    previewChars,
    serverId,
    misconfigured,
  };
}

export function signBody(secret: string, body: string): string {
  const hex = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${hex}`;
}

export function lastFour(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length >= 4) return digits.slice(-4);
  return digits || "unknown";
}

export function parseTextWakeUrl(raw: string | undefined): string | null {
  return parseWakeUrl(raw);
}

export function hmacHeaderName(raw: string | undefined): string {
  const text = nonempty(raw);
  if (!text) return DEFAULT_HMAC_HEADER;
  if (!/^[A-Za-z][A-Za-z0-9-]{0,62}$/.test(text)) return DEFAULT_HMAC_HEADER;
  return text;
}

function parseWakeUrl(raw: string | undefined): string | null {
  if (raw == null) return null;
  const text = raw.trim();
  if (text === "") return null;
  try {
    const parsed = new URL(text);
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname) return null;
    if (!wakeHostAllowed(parsed)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function nonempty(raw: string | undefined): string | null {
  if (raw == null) return null;
  const text = raw.trim();
  return text === "" ? null : text;
}

function hexSecret(raw: string | undefined): string | null {
  const text = nonempty(raw);
  if (!text) return null;
  if (PLACEHOLDER.test(text)) return null;
  if (text.length < 32) return null;
  return text;
}

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}
