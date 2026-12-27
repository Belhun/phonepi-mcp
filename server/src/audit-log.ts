import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
export const AUDIT_MAX_FILES = 5;
export const AUDIT_DEFAULT_LIMIT = 50;
export const AUDIT_MAX_LIMIT = 200;

const SENSITIVE_KEY =
  /token|secret|password|passwd|authorization|api[_-]?key|ws[_-]?token|imageData|binary|blob/i;

export type AuditRecord = Record<string, unknown>;

export interface AuditQuery {
  since?: number;
  category?: string;
  source?: string;
  limit?: number;
}

export function auditDir(): string {
  return process.env.PHONEPI_AUDIT_DIR || path.join(os.homedir(), ".phonepi");
}

export function serverAuditPath(): string {
  return path.join(auditDir(), "audit.jsonl");
}

export function phoneAuditPath(): string {
  return path.join(auditDir(), "phone-audit.jsonl");
}

export function clampAuditQuery(input: AuditQuery = {}): Required<Pick<AuditQuery, "limit">> & AuditQuery {
  const rawLimit = Number(input.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(AUDIT_MAX_LIMIT, Math.max(1, Math.floor(rawLimit)))
    : AUDIT_DEFAULT_LIMIT;
  const since = Number(input.since);
  return {
    since: Number.isFinite(since) ? since : undefined,
    category: typeof input.category === "string" && input.category.trim() ? input.category.trim() : undefined,
    source: typeof input.source === "string" && input.source.trim() ? input.source.trim() : undefined,
    limit,
  };
}

export function redactValue(value: unknown, key?: string): unknown {
  if (key && SENSITIVE_KEY.test(key)) return "[redacted]";
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.includes(";base64,")) return "[binary]";
    if (key === "detailsJson") {
      try {
        return JSON.stringify(redactValue(JSON.parse(value)));
      } catch {
        // Fall through and treat malformed details as a plain string.
      }
    }
    const scrubbed = scrubCredentials(value);
    if (scrubbed.length > 500) return `${scrubbed.slice(0, 500)}…`;
    return scrubbed;
  }
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return "[binary]";
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      out[childKey] = redactValue(child, childKey);
    }
    return out;
  }
  return value;
}

export function appendServerAudit(record: AuditRecord): void {
  appendJsonl(serverAuditPath(), {
    timestampMs: Date.now(),
    ...((redactValue(record) as AuditRecord) || {}),
  });
}

export function appendPhoneAuditEvents(events: unknown): string[] {
  if (!Array.isArray(events)) return [];
  const persisted: string[] = [];
  const knownIds = existingPhoneAuditIds();
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const record = redactValue(event) as AuditRecord;
    const id = typeof record.id === "string" ? record.id : "";
    if (id && knownIds.has(id)) {
      persisted.push(id);
      continue;
    }
    if (appendJsonl(phoneAuditPath(), record)) {
      if (id) {
        knownIds.add(id);
        persisted.push(id);
      }
    }
  }
  return persisted;
}

export function queryPhoneAuditLog(query: AuditQuery = {}): AuditRecord[] {
  const q = clampAuditQuery(query);
  const rows = readJsonlFamily(phoneAuditPath());
  return rows
    .filter((row) => {
      const ts = Number(row.timestampMs ?? row.timestamp ?? 0);
      if (q.since != null && ts < q.since) return false;
      if (q.category && row.category !== q.category) return false;
      if (q.source && row.source !== q.source) return false;
      return true;
    })
    .sort((a, b) => Number(b.timestampMs ?? 0) - Number(a.timestampMs ?? 0))
    .slice(0, q.limit);
}

function ensureDir(): void {
  const dir = auditDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function scrubCredentials(value: string): string {
  return value
    .replace(/(bearer\s+)[A-Za-z0-9._\-+=/]+/gi, "$1[redacted]")
    .replace(/(authorization\s*[:=]\s*).+$/gi, "$1[redacted]")
    .replace(/([?&](?:token|access_token|ws_token|api[_-]?key|password)=)[^&\s]+/gi, "$1[redacted]");
}

function existingPhoneAuditIds(): Set<string> {
  const ids = new Set<string>();
  for (const row of readJsonlFamily(phoneAuditPath())) {
    if (typeof row.id === "string" && row.id) ids.add(row.id);
  }
  return ids;
}

function appendJsonl(filePath: string, record: AuditRecord): boolean {
  try {
    ensureDir();
    rotateIfNeeded(filePath);
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
    return true;
  } catch (error) {
    console.error(
      `[audit] Failed to append ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

function rotateIfNeeded(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const size = fs.statSync(filePath).size;
  if (size < AUDIT_MAX_BYTES) return;

  const oldest = `${filePath}.${AUDIT_MAX_FILES - 1}`;
  if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
  for (let i = AUDIT_MAX_FILES - 2; i >= 1; i--) {
    const src = `${filePath}.${i}`;
    const dest = `${filePath}.${i + 1}`;
    if (fs.existsSync(src)) fs.renameSync(src, dest);
  }
  fs.renameSync(filePath, `${filePath}.1`);
}

function readJsonlFamily(filePath: string): AuditRecord[] {
  const files = [filePath];
  for (let i = 1; i < AUDIT_MAX_FILES; i++) files.push(`${filePath}.${i}`);
  const rows: AuditRecord[] = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") rows.push(parsed as AuditRecord);
      } catch {
        // Skip malformed lines so one bad row cannot hide the rest of the log.
      }
    }
  }
  return rows;
}
