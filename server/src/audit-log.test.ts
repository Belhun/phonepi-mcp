import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import test from "node:test";
import {
  appendPhoneAuditEvents,
  appendServerAudit,
  clampAuditQuery,
  phoneAuditPath,
  queryPhoneAuditLog,
  redactValue,
  serverAuditPath,
} from "./audit-log.js";

function withTempDir(fn: () => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-audit-"));
  const previous = process.env.PHONEPI_AUDIT_DIR;
  process.env.PHONEPI_AUDIT_DIR = dir;
  try {
    fn();
  } finally {
    if (previous == null) delete process.env.PHONEPI_AUDIT_DIR;
    else process.env.PHONEPI_AUDIT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("clampAuditQuery defaults and caps limit", () => {
  assert.equal(clampAuditQuery({}).limit, 50);
  assert.equal(clampAuditQuery({ limit: 999 }).limit, 200);
  assert.equal(clampAuditQuery({ limit: 0 }).limit, 1);
});

test("redactValue strips secrets and binary blobs", () => {
  const redacted = redactValue({
    tool: "copy_to_clipboard",
    wsToken: "super-secret",
    nested: { authorization: "Bearer abc", imageData: "data:image/png;base64,AAAA" },
    photo: "data:image/jpeg;base64,bbbb",
    note: "Authorization: Bearer audit-example",
    longPhoto: `data:image/png;base64,${"A".repeat(600)}`,
    detailsJson: JSON.stringify({ token: "abc", stream: "music" }),
  }) as Record<string, unknown>;
  assert.equal(redacted.wsToken, "[redacted]");
  assert.equal((redacted.nested as Record<string, unknown>).authorization, "[redacted]");
  assert.equal(redacted.photo, "[binary]");
  assert.equal(redacted.longPhoto, "[binary]");
  assert.equal(String(redacted.note).includes("audit-example"), false);
  assert.equal(String(redacted.detailsJson).includes("abc"), false);
  JSON.parse(String(redacted.detailsJson));
});

test("server and phone logs append JSONL with owner-only mode", () => {
  withTempDir(() => {
    appendServerAudit({ action: "mcp_tool", tool: "get_battery_level", token: "abc" });
    appendPhoneAuditEvents([
      {
        id: "evt-1",
        timestampMs: 100,
        category: "volume",
        source: "external_or_system",
        action: "volume_changed",
      },
    ]);

    const serverFile = serverAuditPath();
    const phoneFile = phoneAuditPath();
    assert.equal(fs.existsSync(serverFile), true);
    assert.equal(fs.existsSync(phoneFile), true);
    assert.equal(fs.statSync(serverFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(phoneFile).mode & 0o777, 0o600);

    const serverLine = JSON.parse(fs.readFileSync(serverFile, "utf8").trim());
    assert.equal(serverLine.token, "[redacted]");
    assert.equal(serverLine.tool, "get_battery_level");
  });
});

test("queryPhoneAuditLog filters by since, category, and source", () => {
  withTempDir(() => {
    appendPhoneAuditEvents([
      { id: "a", timestampMs: 10, category: "volume", source: "phonepi", action: "volume_changed" },
      { id: "b", timestampMs: 20, category: "settings", source: "external_or_system", action: "setting_changed" },
      { id: "c", timestampMs: 30, category: "volume", source: "external_or_system", action: "volume_changed" },
    ]);
    const rows = queryPhoneAuditLog({ since: 15, category: "volume", source: "external_or_system", limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "c");
  });
});

test("appendPhoneAuditEvents deduplicates by id and returns persisted ids", () => {
  withTempDir(() => {
    const first = appendPhoneAuditEvents([
      { id: "evt-1", timestampMs: 1, category: "volume", source: "phonepi", action: "volume_changed" },
    ]);
    const second = appendPhoneAuditEvents([
      { id: "evt-1", timestampMs: 1, category: "volume", source: "phonepi", action: "volume_changed" },
      { id: "evt-2", timestampMs: 2, category: "volume", source: "phonepi", action: "volume_changed" },
    ]);
    assert.deepEqual(first, ["evt-1"]);
    assert.deepEqual(second, ["evt-1", "evt-2"]);
    const lines = fs.readFileSync(phoneAuditPath(), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
  });
});
