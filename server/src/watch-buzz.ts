/**
 * Silent watch buzz. Invalid input never reaches the phone.
 * The watch picks the waveform. Callers cannot send raw timings.
 * Keep the allowlist in sync with WatchBuzz.kt on the phone and the watch.
 */

import type { ValidatedCommandArgs } from "./alarm-commands.js";
import { forbiddenAssistantText } from "./assistant-events.js";

export const WATCH_VIBRATE_COMMAND = "watch_vibrate";
export const WATCH_BUZZ_PATH = "/phonewatch/vibrate";
export const WATCH_TITLE_MAX = 80;
export const WATCH_BODY_MAX = 240;
export const WATCH_DEFAULT_TITLE = "Grok Bot";
export const WATCH_DEFAULT_BODY = "Hey, look at your watch";
export const WATCH_BUZZ_PER_MINUTE = 10;

const PATTERN_ALIASES: Record<string, string> = {
  double: "double_pulse",
  double_pulse: "double_pulse",
  "double-pulse": "double_pulse",
  short: "short",
  long: "long",
};

const INTENSITIES = new Set(["low", "medium", "high"]);
const ALLOWED = new Set(["pattern", "intensity", "label", "title", "body"]);
const SECRET_KEY =
  /token|password|secret|authorization|authkey|credential|cookie/i;
const CONTROL = /[\u0000-\u001F\u007F]/;

export function validateWatchVibrateArgs(
  args: Record<string, unknown>
): ValidatedCommandArgs {
  for (const key of Object.keys(args)) {
    if (SECRET_KEY.test(key)) {
      return { ok: false, error: "arguments must not include a secret field" };
    }
    if (!ALLOWED.has(key)) {
      const shown = key.replace(/[^\w.-]/g, "").slice(0, 40) || "invalid";
      return { ok: false, error: `unknown argument: ${shown}` };
    }
  }

  const pattern = readChoice(
    args.pattern,
    "pattern must be double_pulse, short, or long",
    (raw) => PATTERN_ALIASES[raw] ?? null,
    "double_pulse"
  );
  if (!pattern.ok) return pattern;

  const intensity = readChoice(
    args.intensity,
    "intensity must be low, medium, or high",
    (raw) => (INTENSITIES.has(raw) ? raw : null),
    "medium"
  );
  if (!intensity.ok) return intensity;

  const title = readText(args.title, WATCH_TITLE_MAX, "title");
  if (!title.ok) return title;
  const body = readText(args.body, WATCH_BODY_MAX, "body");
  if (!body.ok) return body;
  const label = readText(args.label, WATCH_BODY_MAX, "label");
  if (!label.ok) return label;

  return {
    ok: true,
    args: {
      pattern: pattern.value,
      intensity: intensity.value,
      title: title.text ?? WATCH_DEFAULT_TITLE,
      body: body.text ?? label.text ?? WATCH_DEFAULT_BODY,
    },
  };
}

function readChoice(
  value: unknown,
  error: string,
  map: (raw: string) => string | null,
  fallback: string
): { ok: true; value: string } | { ok: false; error: string } {
  if (value == null || value === "") return { ok: true, value: fallback };
  if (typeof value !== "string") return { ok: false, error };
  const mapped = map(value.trim().toLowerCase());
  if (!mapped) return { ok: false, error };
  return { ok: true, value: mapped };
}

function readText(
  value: unknown,
  max: number,
  field: string
): { ok: true; text: string | null } | { ok: false; error: string } {
  if (value == null) return { ok: true, text: null };
  if (typeof value !== "string") {
    return { ok: false, error: `${field} must be a string` };
  }
  const text = value.trim().replace(/\s+/g, " ");
  if (text === "") return { ok: true, text: null };
  if (text.length > max) {
    return { ok: false, error: `${field} must be at most ${max} characters` };
  }
  if (CONTROL.test(text)) {
    return { ok: false, error: `${field} must not contain control characters` };
  }
  const unsafe = forbiddenAssistantText(text);
  if (unsafe) return { ok: false, error: unsafe };
  return { ok: true, text };
}
