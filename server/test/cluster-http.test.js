import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startLoopbackHttp } from "../dist/loopback-http.js";
import { TEST_READ_AUTH, TEST_READ_TOKEN, readHeaders } from "./read-auth-fixture.js";
import { parseClusterServers, readTextingOwnerRecord } from "../dist/cluster-config.js";
import { emptyBridge, parsePeerStatus } from "../dist/cluster-status.js";
import {
  parseClusterSecret,
  requireClusterSecrets,
  resetClusterControlCooldownForTests,
} from "../dist/cluster-http.js";

const TEST_WS_TOKEN = "cluster-ws-token-must-be-32-chars";
const TEST_ADMIN_TOKEN = "cluster-admin-token-32-chars-ok!";
const TEST_STATUS_TOKEN = "cluster-status-token-32-chars-ok";

function adminHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
    ...extra,
  };
}

const servers = parseClusterServers({
  servers: [
    {
      id: "hp",
      name: "HP",
      tailscaleName: "hp1.tailcbcc46.ts.net",
      tailscaleIp: "100.108.138.113",
      httpPort: 11043,
    },
    {
      id: "dell",
      name: "Dell",
      tailscaleName: "dell-mini-pc.tailcbcc46.ts.net",
      tailscaleIp: "100.79.4.36",
      httpPort: 11043,
    },
    {
      id: "box",
      name: "Box",
      tailscaleName: "grokbot-box.tailcbcc46.ts.net",
      httpPort: 11045,
    },
  ],
});

function request(port, pathname, { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, raw });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function withApi(fn, extra = {}) {
  resetClusterControlCooldownForTests();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-cluster-http-"));
  const started = await startLoopbackHttp({
    port: 0,
    wsPort: 11041,
    bridge: {
      isPhoneConnected: () => true,
      callPhoneTool: async () => ({}),
    },
    wsListening: () => true,
    readAuth: TEST_READ_AUTH,
    env: {
      HOME: home,
      PHONEPI_SERVER_ID: "hp",
      PHONEPI_WS_TOKEN: TEST_WS_TOKEN,
      PHONEPI_CLUSTER_ADMIN_TOKEN: TEST_ADMIN_TOKEN,
      PHONEPI_CLUSTER_STATUS_TOKEN: TEST_STATUS_TOKEN,
      PHONEPI_CLUSTER_CONTROL_COOLDOWN_MS: "0",
      ...extra.env,
    },
    cluster: {
      config: extra.config ?? { servers, selfId: "hp", source: "test" },
      env: {
        HOME: home,
        PHONEPI_SERVER_ID: extra.config?.selfId ?? "hp",
        PHONEPI_WS_TOKEN: TEST_WS_TOKEN,
        PHONEPI_CLUSTER_ADMIN_TOKEN: TEST_ADMIN_TOKEN,
        PHONEPI_CLUSTER_STATUS_TOKEN: TEST_STATUS_TOKEN,
        PHONEPI_CLUSTER_CONTROL_COOLDOWN_MS: "0",
        ...extra.env,
      },
      fetchPeer:
        extra.fetchPeer ??
        (async (server) => ({
          id: "hp",
          name: "spoofed",
          role: "primary",
          tailscaleName: server.tailscaleName,
          tailscaleIp: server.tailscaleIp,
          httpPort: server.httpPort,
          version: "1.0.30",
          buildCommit: "peer",
          uptimeSeconds: 1,
          up: server.id === "dell",
          phoneConnected: false,
          wsListening: server.id === "dell",
          self: false,
          textingOwner: "hp",
          textingEpoch: 1,
          bridge: emptyBridge(),
        })),
      postPeer: extra.postPeer ?? (async () => ({ status: 200 })),
    },
  });
  assert.ok(started);
  try {
    return await fn(started.port, home);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
  }
}

test("GET /api/status requires a token and reports local role", async () => {
  await withApi(async (port) => {
    const denied = await request(port, "/api/status");
    assert.equal(denied.status, 401);
    const ok = await request(port, "/api/status", { headers: readHeaders() });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.id, "hp");
    assert.equal(ok.json.role, "primary");
    assert.equal(ok.json.phoneConnected, true);
    assert.equal(ok.json.self, true);
    assert.equal(Object.hasOwn(ok.json, "token"), false);
  });
});

test("GET /api/cluster aggregates peers in HP > Dell > box order", async () => {
  await withApi(async (port) => {
    const res = await request(port, "/api/cluster", { headers: readHeaders() });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.json.servers.map((s) => s.id),
      ["hp", "dell", "box"]
    );
    assert.equal(res.json.active, "hp");
    assert.equal(res.json.servers[1].up, true);
    assert.equal(res.json.servers[2].up, false);
  });
});

test("POST pin/promote/texting-owner require confirm: true", async () => {
  await withApi(async (port, home) => {
    const noConfirm = await request(port, "/api/cluster/pin", {
      method: "POST",
      headers: adminHeaders(),
      body: { target: "dell" },
    });
    assert.equal(noConfirm.status, 400);
    const pin = await request(port, "/api/cluster/promote", {
      method: "POST",
      headers: adminHeaders(),
      body: { target: "dell", confirm: true },
    });
    assert.equal(pin.status, 200);
    assert.equal(pin.json.pin, "dell");
    assert.equal(fs.readFileSync(path.join(home, ".phonepi", "failover-pin"), "utf8").trim(), "dell");

    const move = await request(port, "/api/cluster/texting-owner", {
      method: "POST",
      headers: adminHeaders(),
      body: { target: "box", confirm: true },
    });
    assert.equal(move.status, 200);
    assert.equal(move.json.textingOwner, "box");
    assert.match(move.json.pairHint, /pairs one computer/);
    const owner = readTextingOwnerRecord(servers, { HOME: home });
    assert.equal(owner.owner, "box");
    assert.equal(owner.epoch, 2);
    assert.equal(move.json.textingEpoch, 2);
    void TEST_READ_TOKEN;
  });
});

test("read tokens cannot pin or move texting ownership", async () => {
  await withApi(async (port) => {
    const pin = await request(port, "/api/cluster/pin", {
      method: "POST",
      headers: readHeaders(),
      body: { target: "dell", confirm: true },
    });
    assert.equal(pin.status, 403);
    const move = await request(port, "/api/cluster/texting-owner", {
      method: "POST",
      headers: readHeaders(),
      body: { target: "box", confirm: true },
    });
    assert.equal(move.status, 403);
    const query = await request(port, `/api/status?token=${TEST_READ_TOKEN}`);
    assert.equal(query.status, 401);
    const statusOk = await request(port, "/api/status", { headers: readHeaders() });
    assert.equal(statusOk.status, 200);
  });
});

test("unknown PHONEPI_SERVER_ID disables control", async () => {
  await withApi(
    async (port) => {
      const pin = await request(port, "/api/cluster/pin", {
        method: "POST",
        headers: adminHeaders(),
        body: { target: "dell", confirm: true },
      });
      assert.equal(pin.status, 503);
    },
    { config: { servers, selfId: null, source: "test" } }
  );
});

test("stale texting-owner epoch is 409", async () => {
  await withApi(async (port, home) => {
    const first = await request(port, "/api/cluster/texting-owner", {
      method: "POST",
      headers: adminHeaders(),
      body: { target: "dell", confirm: true },
    });
    assert.equal(first.status, 200);
    const stale = await request(port, "/api/cluster/texting-owner", {
      method: "POST",
      headers: adminHeaders(),
      body: { target: "box", epoch: 0, confirm: true },
    });
    assert.equal(stale.status, 409);
    assert.equal(readTextingOwnerRecord(servers, { HOME: home }).owner, "dell");
  });
});

test("cluster control cooldown is per caller", async () => {
  await withApi(
    async (port) => {
      const first = await request(port, "/api/cluster/pin", {
        method: "POST",
        headers: adminHeaders(),
        body: { target: "dell", confirm: true },
      });
      assert.equal(first.status, 200);
      const second = await request(port, "/api/cluster/pin", {
        method: "POST",
        headers: adminHeaders(),
        body: { target: "hp", confirm: true },
      });
      assert.equal(second.status, 429);
    },
    { env: { PHONEPI_CLUSTER_CONTROL_COOLDOWN_MS: "60000" } }
  );
});

test("WS token cannot pin once an admin token is set", async () => {
  await withApi(async (port, home) => {
    const pin = await request(port, "/api/cluster/pin", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_WS_TOKEN}` },
      body: { target: "dell", confirm: true },
    });
    assert.equal(pin.status, 403);
    const audit = fs.readFileSync(
      path.join(home, ".phonepi", "audit", "cluster.jsonl"),
      "utf8"
    );
    assert.match(audit, /"status":403/);
  });
});

test("control 401 is audited", async () => {
  await withApi(async (port, home) => {
    const denied = await request(port, "/api/cluster/pin", {
      method: "POST",
      body: { target: "dell", confirm: true },
    });
    assert.equal(denied.status, 401);
    const audit = fs.readFileSync(
      path.join(home, ".phonepi", "audit", "cluster.jsonl"),
      "utf8"
    );
    assert.match(audit, /"status":401/);
  });
});

test("texting-owner is 409 when a peer is unreachable unless force", async () => {
  await withApi(
    async (port) => {
      const blocked = await request(port, "/api/cluster/texting-owner", {
        method: "POST",
        headers: adminHeaders(),
        body: { target: "dell", confirm: true },
      });
      assert.equal(blocked.status, 409);
      const forced = await request(port, "/api/cluster/texting-owner", {
        method: "POST",
        headers: adminHeaders(),
        body: { target: "dell", confirm: true, force: true },
      });
      assert.equal(forced.status, 200);
    },
    {
      fetchPeer: async () => {
        throw new Error("down");
      },
    }
  );
});

test("texting-owner is 207 when a replica push fails unless force", async () => {
  await withApi(
    async (port) => {
      const failed = await request(port, "/api/cluster/texting-owner", {
        method: "POST",
        headers: adminHeaders(),
        body: { target: "dell", confirm: true },
      });
      assert.equal(failed.status, 207);
      assert.equal(failed.json.ok, false);
      const forced = await request(port, "/api/cluster/texting-owner", {
        method: "POST",
        headers: adminHeaders(),
        body: { target: "box", confirm: true, force: true },
      });
      assert.equal(forced.status, 200);
      assert.ok(Array.isArray(failed.json.peers));
    },
    {
      postPeer: async () => ({ status: 500 }),
    }
  );
});

test("cluster secrets reject short and placeholder values", () => {
  assert.equal(parseClusterSecret("short").ok, false);
  assert.equal(parseClusterSecret("please-changeme-this-token-is-long").ok, false);
  assert.equal(parseClusterSecret(TEST_ADMIN_TOKEN).ok, true);
  const weak = requireClusterSecrets({
    PHONEPI_CLUSTER_ADMIN_TOKEN: "not-long-enough",
  });
  assert.equal(weak.ok, false);
  const missing = requireClusterSecrets({});
  assert.equal(missing.ok, true);
});

test("incoming owner epoch jump is capped", async () => {
  await withApi(async (port) => {
    const first = await request(port, "/api/cluster/texting-owner", {
      method: "POST",
      headers: adminHeaders(),
      body: { target: "dell", confirm: true },
    });
    assert.equal(first.status, 200);
    const jump = await request(port, "/api/cluster/texting-owner", {
      method: "POST",
      headers: adminHeaders(),
      body: { target: "box", epoch: 50000, confirm: true },
    });
    assert.equal(jump.status, 409);
  });
});

test("peer status is keyed by the configured server, not the peer-reported id", () => {
  const parsed = parsePeerStatus(
    {
      id: "hp",
      up: true,
      wsListening: true,
      phoneConnected: false,
      bridge: emptyBridge(),
    },
    servers[1],
    servers
  );
  assert.equal(parsed.id, "dell");
  assert.equal(parsed.name, "Dell");
  assert.equal(parsed.role, "standby");
});
