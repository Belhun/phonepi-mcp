import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { isPhoneCommand, validatePhoneCommandArgs } from "../dist/commands.js";
import { startLoopbackHttp } from "../dist/loopback-http.js";
import {
  WATCH_BUZZ_PATH,
  WATCH_DEFAULT_BODY,
  WATCH_DEFAULT_TITLE,
  validateWatchVibrateArgs,
} from "../dist/watch-buzz.js";

function postCommand(port, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/command",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, json: JSON.parse(raw), raw });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

test("watch_vibrate is a token command with a fixed message path", () => {
  assert.equal(isPhoneCommand("watch_vibrate"), true);
  assert.equal(isPhoneCommand("vibrate_watch"), false);
  assert.equal(WATCH_BUZZ_PATH, "/phonewatch/vibrate");
});

test("watch_vibrate defaults are silent and carry no secret fields", () => {
  const parsed = validateWatchVibrateArgs({});
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.args, {
    pattern: "double_pulse",
    intensity: "medium",
    title: WATCH_DEFAULT_TITLE,
    body: WATCH_DEFAULT_BODY,
  });
  assert.equal(Object.hasOwn(parsed.args, "token"), false);
  assert.equal(Object.hasOwn(parsed.args, "timings"), false);
  assert.equal(Object.hasOwn(parsed.args, "sound"), false);
});

test("watch_vibrate folds label into body and normalizes aliases", () => {
  const parsed = validatePhoneCommandArgs("watch_vibrate", {
    pattern: "double",
    intensity: "HIGH",
    title: "Chief of Staff",
    label: "Stand up",
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.args.pattern, "double_pulse");
  assert.equal(parsed.args.intensity, "high");
  assert.equal(parsed.args.title, "Chief of Staff");
  assert.equal(parsed.args.body, "Stand up");
  assert.equal(Object.hasOwn(parsed.args, "label"), false);
});

test("watch_vibrate prefers body over label", () => {
  const parsed = validateWatchVibrateArgs({
    body: "Look at your watch",
    label: "ignored",
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.args.body, "Look at your watch");
});

test("watch_vibrate rejects bad input before the phone", () => {
  const cases = [
    [{ pattern: "siren" }, /pattern/],
    [{ intensity: 9 }, /intensity/],
    [{ timings: [0, 5000] }, /unknown argument/],
    [{ token: "nope" }, /secret field/],
    [{ body: "https://example.com" }, /links/],
    [{ title: "send the password" }, /credentials/],
    [{ body: "x".repeat(241) }, /at most 240/],
    [{ title: 12 }, /title must be a string/],
  ];
  for (const [args, pattern] of cases) {
    const parsed = validateWatchVibrateArgs(args);
    assert.equal(parsed.ok, false, JSON.stringify(args));
    assert.match(parsed.error, pattern);
  }
});

test("POST /api/command watch_vibrate requires the bearer token and a connected phone", async () => {
  const calls = [];
  const started = await startLoopbackHttp({
    port: 0,
    wsPort: 11041,
    bridge: {
      isPhoneConnected: () => true,
      callPhoneTool: async (name, args) => {
        calls.push({ name, args });
        return { status: "success", sound: false, nodes: 1, pattern: args.pattern };
      },
    },
    commandToken: "test-token",
  });
  assert.ok(started);
  try {
    const missing = await postCommand(started.port, {
      command: "watch_vibrate",
      arguments: {},
    });
    assert.equal(missing.status, 401);
    assert.equal(calls.length, 0);

    const alias = await postCommand(
      started.port,
      { command: "vibrate_watch", arguments: {} },
      { Authorization: "Bearer test-token" }
    );
    assert.equal(alias.status, 403);
    assert.equal(calls.length, 0);

    const bad = await postCommand(
      started.port,
      { command: "watch_vibrate", arguments: { pattern: "alarm" } },
      { Authorization: "Bearer test-token" }
    );
    assert.equal(bad.status, 400);
    assert.equal(calls.length, 0);

    const ok = await postCommand(
      started.port,
      {
        command: "watch_vibrate",
        arguments: {
          title: "Grok Bot",
          body: "Hey, look at your watch",
          pattern: "short",
          intensity: "low",
        },
      },
      { Authorization: "Bearer test-token" }
    );
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "watch_vibrate");
    assert.deepEqual(calls[0].args, {
      pattern: "short",
      intensity: "low",
      title: "Grok Bot",
      body: "Hey, look at your watch",
    });
    assert.equal(ok.json.isError, false);
    const body = JSON.parse(ok.json.text);
    assert.equal(body.sound, false);
    assert.equal(body.nodes, 1);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
  }
});

test("POST /api/command watch_vibrate is 503 when the phone is offline", async () => {
  let calls = 0;
  const started = await startLoopbackHttp({
    port: 0,
    wsPort: 11041,
    bridge: {
      isPhoneConnected: () => false,
      callPhoneTool: async () => {
        calls += 1;
        return { leaked: true };
      },
    },
    commandToken: "test-token",
  });
  assert.ok(started);
  try {
    const res = await postCommand(
      started.port,
      { command: "watch_vibrate", arguments: {} },
      { Authorization: "Bearer test-token" }
    );
    assert.equal(res.status, 503);
    assert.equal(calls, 0);
    assert.match(res.json.text, /Phone not connected/);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
  }
});
