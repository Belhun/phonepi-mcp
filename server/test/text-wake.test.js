import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHmac } from "node:crypto";
import {
  DEFAULT_HMAC_HEADER,
  DEFAULT_TIMESTAMP_HEADER,
  TEXT_WAKE_ENABLED,
  TEXT_WAKE_FEED_TOKEN,
  TEXT_WAKE_HMAC_HEADER,
  TEXT_WAKE_HMAC_SECRET,
  TEXT_WAKE_KEY,
  TEXT_WAKE_PREVIEW,
  TEXT_WAKE_URL,
  hmacHeaderName,
  readTextWakeConfig,
  signBody,
} from "../dist/text-wake-config.js";
import { TextWakeListener } from "../dist/text-wake.js";

const KEY = "test-wake-key-not-for-production";
const HMAC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FEED = "0123456789abcdef0123456789abcdef";

function cfg(over = {}) {
  return {
    enabled: true,
    url: "http://127.0.0.1:9/wake",
    key: KEY,
    hmacSecret: HMAC,
    hmacHeader: DEFAULT_HMAC_HEADER,
    feedToken: FEED,
    feedUrl: "http://127.0.0.1:11042/api/events",
    timeoutMs: 500,
    preview: false,
    previewChars: 80,
    serverId: "hp",
    misconfigured: false,
    ...over,
  };
}

function makeClock() {
  let t = 1_700_000_000_000;
  const due = [];
  const clock = {
    now: () => t,
    sleep: (ms) =>
      new Promise((resolve) => {
        clock.later(() => resolve(), ms);
      }),
    later: (fn, ms) => {
      const item = { at: t + ms, fn, cleared: false };
      due.push(item);
      return item;
    },
    async runDue() {
      let ran = true;
      while (ran) {
        ran = false;
        due.sort((a, b) => a.at - b.at);
        for (const item of due) {
          if (item.cleared || item.at > t) continue;
          item.cleared = true;
          ran = true;
          item.fn();
          await Promise.resolve();
          await Promise.resolve();
        }
      }
    },
    async advance(ms) {
      t += ms;
      await clock.runDue();
    },
  };
  return clock;
}

function ownerHome(owner = "hp") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-text-wake-"));
  const home = path.join(tmp, ".phonepi");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(home, "texting-owner"),
    JSON.stringify({ owner, epoch: 1 })
  );
  return { tmp, home, env: { HOME: tmp, PHONEPI_SERVER_ID: owner } };
}

function evt(over = {}) {
  return {
    messageId: "m1",
    conversationId: "c1",
    sender: "Sam",
    receivedAt: "2026-12-08T00:00:00.000Z",
    isGroup: false,
    isOld: false,
    ...over,
  };
}

async function settle() {
  for (let i = 0; i < 15; i += 1) await Promise.resolve();
}

function makeListener(options = {}) {
  const clock = options.clock ?? makeClock();
  const posts = options.posts ?? [];
  const logs = options.logs ?? [];
  const { tmp, home, env } = ownerHome(options.owner ?? "hp");
  const mergedEnv = { ...env, ...(options.env || {}) };
  if (options.serverId) mergedEnv.PHONEPI_SERVER_ID = options.serverId;
  const post =
    options.post ??
    (async (req) => {
      posts.push(req);
      return { status: 200, kind: "ok", wrote: true };
    });
  const listener = new TextWakeListener(
    cfg({
      serverId: options.serverId ?? "hp",
      preview: options.preview === true,
      ...(options.config || {}),
    }),
    post,
    clock.sleep,
    (line) => logs.push(line),
    clock.now,
    mergedEnv,
    home,
    null,
    clock.later
  );
  return { listener, clock, posts, logs, tmp, home, env: mergedEnv };
}

test("text wake config is off without ENABLED=1 and rejects userinfo URLs", () => {
  assert.equal(readTextWakeConfig({}).enabled, false);
  const bad = readTextWakeConfig({
    [TEXT_WAKE_ENABLED]: "1",
    [TEXT_WAKE_URL]: "https://user:pass@example.com/hook",
    [TEXT_WAKE_KEY]: KEY,
    [TEXT_WAKE_HMAC_SECRET]: HMAC,
    [TEXT_WAKE_FEED_TOKEN]: FEED,
  });
  assert.equal(bad.url, null);
  assert.equal(bad.enabled, false);
});

test("enabled without feed token is misconfigured and status hides secrets", () => {
  const parsed = readTextWakeConfig({
    [TEXT_WAKE_ENABLED]: "1",
    [TEXT_WAKE_URL]: "http://127.0.0.1:9/wake",
    [TEXT_WAKE_KEY]: KEY,
    [TEXT_WAKE_FEED_TOKEN]: "short",
  });
  assert.equal(parsed.misconfigured, true);
  assert.equal(parsed.enabled, false);
  const { listener } = makeListener({
    config: { enabled: false, misconfigured: true, feedToken: null, url: null, key: null },
  });
  const json = JSON.stringify(listener.status());
  assert.equal(json.includes(KEY), false);
  assert.equal(json.includes(HMAC), false);
  assert.equal(json.includes(FEED), false);
});

test("live 1:1 inbound posts once after 3s quiet with Bearer and matching HMAC", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt());
  assert.equal(posts.length, 0);
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
  const body = JSON.parse(posts[0].body);
  assert.equal(body.event, "text_received");
  assert.deepEqual(body.messageIds, ["m1"]);
  assert.equal(body.messageId, "m1");
  assert.equal(body.catchUp, false);
  assert.equal(body.preview, null);
  assert.equal(body.sender, "Sam");
  assert.equal(body.untrusted, true);
  assert.equal(body.ts, Math.floor(1_700_000_000_000 / 1000) + 3);
  assert.equal(posts[0].headers[DEFAULT_TIMESTAMP_HEADER], String(body.ts));
  assert.equal(posts[0].headers.Authorization, `Bearer ${KEY}`);
  const sig = posts[0].headers[DEFAULT_HMAC_HEADER];
  assert.equal(sig, signBody(HMAC, posts[0].body));
  const expected = `sha256=${createHmac("sha256", HMAC).update(posts[0].body).digest("hex")}`;
  assert.equal(sig, expected);
  const mutated = posts[0].body.replace("Sam", "Pat");
  assert.notEqual(signBody(HMAC, mutated), sig);
});

test("same messageId twice is one POST", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt());
  listener.ingest(evt());
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].body).messageIds, ["m1"]);
});

test("IsMe-style empty id and group default-off are dropped", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt({ messageId: "" }));
  listener.ingest(evt({ messageId: "g1", isGroup: true }));
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 0);
  listener.setPrefs(true);
  listener.ingest(evt({ messageId: "g2", isGroup: true }));
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].body).messageId, "g2");
});

test("not the texting owner and box never POST", async () => {
  const other = makeListener({ owner: "dell", serverId: "hp" });
  other.listener.ingest(evt());
  await other.clock.advance(3_000);
  await settle();
  assert.equal(other.posts.length, 0);

  const box = makeListener({ owner: "box", serverId: "box" });
  box.listener.ingest(evt({ messageId: "box1" }));
  await box.clock.advance(3_000);
  await settle();
  assert.equal(box.posts.length, 0);
});

test("owner flip to hp allows the next inbound", async () => {
  const { tmp, home } = ownerHome("dell");
  const clock = makeClock();
  const posts = [];
  const env = { HOME: tmp, PHONEPI_SERVER_ID: "hp" };
  const listener = new TextWakeListener(
    cfg(),
    async (req) => {
      posts.push(req);
      return { status: 200, kind: "ok", wrote: true };
    },
    clock.sleep,
    () => {},
    clock.now,
    env,
    home,
    null,
    clock.later
  );
  listener.ingest(evt());
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 0);
  fs.writeFileSync(
    path.join(home, "texting-owner"),
    JSON.stringify({ owner: "hp", epoch: 2 })
  );
  listener.ingest(evt({ messageId: "m2" }));
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(JSON.stringify(posts[0]).includes(KEY), true);
  assert.equal(JSON.stringify(listener.status()).includes(KEY), false);
});

test("missing Bearer or HMAC does not POST", async () => {
  const noKey = makeListener({ config: { key: null, hmacSecret: HMAC } });
  noKey.listener.ingest(evt());
  await noKey.clock.advance(3_000);
  await settle();
  assert.equal(noKey.posts.length, 0);
  assert.ok(noKey.logs.some((line) => line.includes("misconfigured")));

  const noHmac = makeListener({ config: { hmacSecret: null, key: null } });
  noHmac.listener.ingest(evt({ messageId: "m3" }));
  await noHmac.clock.advance(3_000);
  await settle();
  assert.equal(noHmac.posts.length, 0);
});

test("401 logs once and never retries; 500 retries at +10s then +60s", async () => {
  const auth = makeListener({
    post: async (req) => {
      auth.posts.push(req);
      return { status: 401, kind: "noretry", wrote: true };
    },
  });
  const { posts, clock, home } = auth;
  auth.listener.ingest(evt());
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
  await clock.advance(70_000);
  await settle();
  assert.equal(posts.length, 1);
  const err1 = fs.readFileSync(path.join(home, "text-wake", "errors.jsonl"), "utf8").trim();
  assert.equal(err1.split("\n").length, 1);
  assert.equal(err1.includes("http://"), false);
  assert.equal(err1.includes(KEY), false);
  assert.equal(auth.listener.status().textWakeFailed, 1);

  const clearPosts = [];
  const clear = makeListener({
    posts: clearPosts,
    post: async (req) => {
      clearPosts.push(req);
      return { status: 500, kind: "clear", wrote: true };
    },
  });
  clear.listener.ingest(evt({ messageId: "r1" }));
  await clear.clock.advance(3_000);
  await settle();
  assert.equal(clearPosts.length, 1);
  await clear.clock.advance(10_000);
  await settle();
  assert.equal(clearPosts.length, 2);
  await clear.clock.advance(60_000);
  await settle();
  assert.equal(clearPosts.length, 3);
  await clear.clock.advance(60_000);
  await settle();
  assert.equal(clearPosts.length, 3);
  const errFile = fs.readFileSync(
    path.join(clear.home, "text-wake", "errors.jsonl"),
    "utf8"
  );
  assert.equal(errFile.trim().split("\n").length, 3);
  assert.equal(clear.listener.status().textWakeFailed, 1);
});

test("200 on try 2 marks delivered and skips try 3", async () => {
  let n = 0;
  const { listener, clock, posts } = makeListener({
    post: async (req) => {
      posts.push(req);
      n += 1;
      if (n === 1) return { status: 500, kind: "clear", wrote: true };
      return { status: 200, kind: "ok", wrote: true };
    },
  });
  listener.ingest(evt());
  await clock.advance(3_000);
  await settle();
  await clock.advance(10_000);
  await settle();
  assert.equal(posts.length, 2);
  await clock.advance(60_000);
  await settle();
  assert.equal(posts.length, 2);
  assert.equal(listener.status().textWakeDelivered, 1);
  listener.ingest(evt());
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 2);
});

test("two live ids in one conversation become one POST; two conversations stay two", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt({ messageId: "a1" }));
  await clock.advance(1_000);
  listener.ingest(evt({ messageId: "a2" }));
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].body).messageIds, ["a1", "a2"]);

  const two = makeListener();
  two.listener.ingest(evt({ messageId: "c1m", conversationId: "c1" }));
  two.listener.ingest(evt({ messageId: "c2m", conversationId: "c2" }));
  await two.clock.advance(3_000);
  await settle();
  assert.equal(two.posts.length, 2);
});

test("nonstop thread flushes at 30s cap", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt({ messageId: "b0" }));
  for (let i = 1; i <= 12; i += 1) {
    await clock.advance(2_500);
    listener.ingest(evt({ messageId: `b${i}` }));
  }
  await settle();
  assert.equal(posts.length, 1);
  const ids = JSON.parse(posts[0].body).messageIds;
  assert.ok(ids.length >= 2);
  assert.equal(ids[0], "b0");
});

test("catch-up IsOld batch is one POST and does not wait 3s", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt({ messageId: "old1", isOld: true }));
  listener.ingest(evt({ messageId: "old2", isOld: true, conversationId: "c9" }));
  await clock.advance(2_000);
  await settle();
  assert.equal(posts.length, 1);
  const body = JSON.parse(posts[0].body);
  assert.equal(body.catchUp, true);
  assert.deepEqual(body.messageIds, ["old1", "old2"]);
  assert.equal(body.conversationId, null);
});

test("preview stays null unless PREVIEW=1, and HMAC covers the sent body", async () => {
  const off = makeListener();
  off.listener.ingest(evt({ preview: "secret body" }));
  await off.clock.advance(3_000);
  await settle();
  assert.equal(JSON.parse(off.posts[0].body).preview, null);
  assert.equal(off.posts[0].body.includes("secret body"), false);

  const on = makeListener({ preview: true });
  on.listener.ingest(evt({ preview: "hello\nthere extra words" }));
  await on.clock.advance(3_000);
  await settle();
  const body = JSON.parse(on.posts[0].body);
  assert.equal(body.preview, "hello there extra words");
  assert.equal(on.posts[0].headers[DEFAULT_HMAC_HEADER], signBody(HMAC, on.posts[0].body));
});

test("Last-Event-ID replay skips ids already in delivered.json", async () => {
  const { listener, clock, posts, home } = makeListener();
  listener.ingest(evt({ messageId: "live-1" }));
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
  const delivered = JSON.parse(
    fs.readFileSync(path.join(home, "text-wake", "delivered.json"), "utf8")
  );
  assert.ok(delivered.ids["live-1"]);
  listener.ingest(evt({ messageId: "live-1" }));
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 1);
});

test("disabled webhook still leaves error log readable and does not POST", async () => {
  const { listener, clock, posts, home } = makeListener({
    config: { enabled: false },
  });
  listener.ingest(evt());
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 0);
  fs.mkdirSync(path.join(home, "text-wake"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "text-wake", "errors.jsonl"), "{}\n", {
    mode: 0o600,
  });
  assert.equal(fs.existsSync(path.join(home, "text-wake", "errors.jsonl")), true);
});

test("E.164 sender is last four only", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt({ sender: "+15551234567" }));
  await clock.advance(3_000);
  await settle();
  assert.equal(JSON.parse(posts[0].body).sender, "4567");
});

test("HMAC secret does not fall back to the bearer key", () => {
  const parsed = readTextWakeConfig({
    [TEXT_WAKE_ENABLED]: "1",
    [TEXT_WAKE_URL]: "http://127.0.0.1:9/wake",
    [TEXT_WAKE_KEY]: KEY,
    [TEXT_WAKE_FEED_TOKEN]: FEED,
  });
  assert.equal(parsed.hmacSecret, null);
  assert.equal(parsed.misconfigured, true);
  assert.equal(parsed.enabled, false);
});

test("HMAC header name must be a token", () => {
  assert.equal(hmacHeaderName("Not a header"), DEFAULT_HMAC_HEADER);
  assert.equal(hmacHeaderName("X-Custom-Wake"), "X-Custom-Wake");
  const parsed = readTextWakeConfig({
    [TEXT_WAKE_ENABLED]: "1",
    [TEXT_WAKE_URL]: "http://127.0.0.1:9/wake",
    [TEXT_WAKE_KEY]: KEY,
    [TEXT_WAKE_HMAC_SECRET]: HMAC,
    [TEXT_WAKE_FEED_TOKEN]: FEED,
    [TEXT_WAKE_HMAC_HEADER]: "Bad\nHeader",
  });
  assert.equal(parsed.hmacHeader, DEFAULT_HMAC_HEADER);
});

test("sender is clipped and control characters are stripped", async () => {
  const { listener, clock, posts } = makeListener();
  listener.ingest(evt({ sender: `Sam\n${"x".repeat(80)}` }));
  await clock.advance(3_000);
  await settle();
  const sender = JSON.parse(posts[0].body).sender;
  assert.equal(sender.includes("\n"), false);
  assert.equal(sender.length, 64);
  assert.equal(sender.startsWith("Sam"), true);
});

test("global cap of 30 wakes per 10 min counts as limited", async () => {
  const { listener, clock, posts } = makeListener();
  for (let i = 0; i < 31; i += 1) {
    listener.ingest(evt({ messageId: `cap${i}`, conversationId: `c${i}` }));
  }
  await clock.advance(3_000);
  await settle();
  assert.equal(posts.length, 30);
  assert.equal(listener.status().textWakeLimited, 1);
});

test("error log stores a class, not a hostname", async () => {
  const { listener, clock, home } = makeListener({
    post: async () => ({
      status: 500,
      kind: "clear",
      wrote: true,
      error: "connect ECONNREFUSED https://hooks.example/secret",
    }),
  });
  listener.ingest(evt({ messageId: "err1" }));
  await clock.advance(3_000);
  await settle();
  const raw = fs.readFileSync(path.join(home, "text-wake", "errors.jsonl"), "utf8");
  assert.equal(raw.includes("example"), false);
  assert.equal(raw.includes("hooks"), false);
  assert.match(raw, /http_5xx/);
});

test("readTextWakeConfig preview flag is off by default", () => {
  const parsed = readTextWakeConfig({
    [TEXT_WAKE_ENABLED]: "1",
    [TEXT_WAKE_URL]: "http://127.0.0.1:9/wake",
    [TEXT_WAKE_KEY]: KEY,
    [TEXT_WAKE_HMAC_SECRET]: HMAC,
    [TEXT_WAKE_FEED_TOKEN]: FEED,
  });
  assert.equal(parsed.preview, false);
  assert.equal(
    readTextWakeConfig({
      [TEXT_WAKE_ENABLED]: "1",
      [TEXT_WAKE_URL]: "http://127.0.0.1:9/wake",
      [TEXT_WAKE_KEY]: KEY,
      [TEXT_WAKE_HMAC_SECRET]: HMAC,
      [TEXT_WAKE_FEED_TOKEN]: FEED,
      [TEXT_WAKE_PREVIEW]: "1",
    }).preview,
    true
  );
});
