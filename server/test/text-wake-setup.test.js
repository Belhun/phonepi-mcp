import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  applyTextWakeSetup,
  generateFeedToken,
  parseEnvFile,
  refuseBox,
} from "../dist/text-wake-setup.js";

function tmpEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-text-wake-setup-"));
  const file = path.join(dir, "env");
  return { dir, file };
}

test("helper refuses PHONEPI_SERVER_ID=box unless --allow-box", () => {
  assert.match(refuseBox({ PHONEPI_SERVER_ID: "box" }, false), /box/);
  assert.equal(refuseBox({ PHONEPI_SERVER_ID: "box" }, true), null);
  assert.equal(refuseBox({ PHONEPI_SERVER_ID: "hp" }, false), null);
  const { file } = tmpEnv();
  const result = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "box", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key",
  });
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(file), false);
});

test("setup generates a feed token, writes mode 600, and does not print it", () => {
  const { file } = tmpEnv();
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => logs.push(args.join(" "));
  let result;
  try {
    result = applyTextWakeSetup({
      env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
      confirm: true,
      url: "http://127.0.0.1:9/wake",
      key: "test-key-not-real",
      restart: false,
    });
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  assert.equal(result.ok, true);
  assert.equal(result.createdToken, true);
  const raw = fs.readFileSync(file, "utf8");
  const parsed = parseEnvFile(raw);
  const token = parsed.get("PHONEPI_TEXT_WAKE_FEED_TOKEN");
  assert.ok(token && token.length >= 64);
  assert.equal(parsed.get("PHONEPI_TEXT_WAKE_ENABLED"), "1");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const joined = logs.join("\n");
  assert.equal(joined.includes(token), false);
});

test("second setup run leaves the existing feed token", () => {
  const { file } = tmpEnv();
  const first = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: false,
  });
  const token = parseEnvFile(fs.readFileSync(file, "utf8")).get(
    "PHONEPI_TEXT_WAKE_FEED_TOKEN"
  );
  const second = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: false,
  });
  assert.equal(second.ok, true);
  assert.equal(second.unchangedToken, true);
  assert.equal(second.createdToken, false);
  assert.equal(
    parseEnvFile(fs.readFileSync(file, "utf8")).get("PHONEPI_TEXT_WAKE_FEED_TOKEN"),
    token
  );
  assert.ok(first.createdToken);
});

test("standby Dell copy writes ENABLED=0", () => {
  const { file } = tmpEnv();
  const result = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "dell", PHONEPI_ENV_FILE: file },
    confirm: true,
    standby: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: false,
  });
  assert.equal(result.ok, true);
  assert.equal(parseEnvFile(fs.readFileSync(file, "utf8")).get("PHONEPI_TEXT_WAKE_ENABLED"), "0");
});

test("rotate-feed writes a new token without printing it", () => {
  const { file } = tmpEnv();
  applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: false,
  });
  const before = parseEnvFile(fs.readFileSync(file, "utf8")).get(
    "PHONEPI_TEXT_WAKE_FEED_TOKEN"
  );
  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  let result;
  try {
    result = applyTextWakeSetup({
      env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
      confirm: true,
      rotateFeed: true,
      restart: false,
    });
  } finally {
    console.log = orig;
  }
  const after = parseEnvFile(fs.readFileSync(file, "utf8")).get(
    "PHONEPI_TEXT_WAKE_FEED_TOKEN"
  );
  assert.equal(result.ok, true);
  assert.notEqual(after, before);
  assert.equal(logs.join("\n").includes(after), false);
  assert.equal(logs.join("\n").includes(before), false);
});

test("generateFeedToken is 32+ hex and openssl path is unused in tests that mock nothing", () => {
  const token = generateFeedToken();
  assert.match(token, /^[0-9a-f]{64}$/i);
});

test("CLI text-wake-setup on box exits without writing", () => {
  const { file } = tmpEnv();
  const cli = new URL("../dist/cluster-cli.js", import.meta.url);
  const result = spawnSync(process.execPath, [cli.pathname, "text-wake-setup", "--confirm"], {
    env: {
      ...process.env,
      PHONEPI_SERVER_ID: "box",
      PHONEPI_ENV_FILE: file,
    },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /box/i);
  assert.equal(result.stdout.includes("PHONEPI_TEXT_WAKE_FEED_TOKEN"), false);
  assert.equal(fs.existsSync(file), false);
});
