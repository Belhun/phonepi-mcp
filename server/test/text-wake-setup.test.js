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
  patchEnvFile,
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

test("setup generates an HMAC secret and keeps comments and unrelated keys", () => {
  const { file } = tmpEnv();
  fs.writeFileSync(
    file,
    "# keep this comment\nPHONEPI_WS_TOKEN=existing-token\nPHONEPI_SERVER_ID=hp\n"
  );
  const result = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: false,
  });
  assert.equal(result.ok, true);
  const raw = fs.readFileSync(file, "utf8");
  assert.match(raw, /# keep this comment/);
  assert.match(raw, /PHONEPI_WS_TOKEN=existing-token/);
  const parsed = parseEnvFile(raw);
  assert.ok(parsed.get("PHONEPI_TEXT_WAKE_HMAC_SECRET")?.length >= 64);
  assert.equal(result.createdHmac, true);
});

test("setup refuses a box id from the env file even when process env is hp", () => {
  const { file } = tmpEnv();
  fs.writeFileSync(file, "PHONEPI_SERVER_ID=box\n");
  const result = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: false,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /box/);
  assert.equal(fs.readFileSync(file, "utf8").includes("PHONEPI_TEXT_WAKE_FEED_TOKEN"), false);
});

test("setup refuses an unknown server id", () => {
  assert.match(refuseBox({}, false, ""), /unknown/);
});

test("setup rejects a URL that is not https off loopback and control characters", () => {
  const { file } = tmpEnv();
  const httpPublic = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://hooks.example/wake",
    key: "test-key-not-real",
    restart: false,
  });
  assert.equal(httpPublic.ok, false);
  const control = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key\nnot-real",
    restart: false,
  });
  assert.equal(control.ok, false);
});

test("patchEnvFile keeps quotes and comments", () => {
  const next = patchEnvFile(
    "# hi\nFOO=\"old\"\nBAR=keep\n",
    { FOO: "new" }
  );
  assert.equal(next, "# hi\nFOO=\"new\"\nBAR=keep\n");
});

test("standby and non-owner restarts never touch gmessages", () => {
  const { file } = tmpEnv();
  const seen = [];
  const result = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "dell", PHONEPI_ENV_FILE: file },
    confirm: true,
    standby: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: true,
    restartUnits: (opts) => {
      seen.push(opts);
      return { ok: true };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [{ gmessages: false }]);
});

test("owner restart includes gmessages via try-restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-text-wake-owner-"));
  const home = path.join(dir, ".phonepi");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "texting-owner"), JSON.stringify({ owner: "hp", epoch: 1 }));
  const file = path.join(dir, "env");
  const seen = [];
  const result = applyTextWakeSetup({
    env: { HOME: dir, PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: true,
    restartUnits: (opts) => {
      seen.push(opts);
      return { ok: true };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [{ gmessages: true }]);
});

test("restart failure is returned to the caller", () => {
  const { file } = tmpEnv();
  const result = applyTextWakeSetup({
    env: { PHONEPI_SERVER_ID: "hp", PHONEPI_ENV_FILE: file },
    confirm: true,
    url: "http://127.0.0.1:9/wake",
    key: "test-key-not-real",
    restart: true,
    restartUnits: () => ({ ok: false, error: "try-restart phonepi-server failed" }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /try-restart/);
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
