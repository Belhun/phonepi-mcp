import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startLoopbackHttp } from "../dist/loopback-http.js";
import { TEST_READ_AUTH, TEST_READ_TOKEN, readHeaders } from "./read-auth-fixture.js";
import { parseClusterServers } from "../dist/cluster-config.js";
import { emptyBridge } from "../dist/cluster-status.js";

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

async function withApi(fn) {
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
    env: { HOME: home, PHONEPI_SERVER_ID: "hp" },
    cluster: {
      config: { servers, selfId: "hp", source: "test" },
      fetchPeer: async (server) => ({
        id: server.id,
        name: server.name,
        role: server.id === "dell" ? "standby" : "fallback",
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
        bridge: emptyBridge(),
      }),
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
      headers: readHeaders(),
      body: { target: "dell" },
    });
    assert.equal(noConfirm.status, 400);
    const pin = await request(port, "/api/cluster/promote", {
      method: "POST",
      headers: readHeaders(),
      body: { target: "dell", confirm: true },
    });
    assert.equal(pin.status, 200);
    assert.equal(pin.json.pin, "dell");
    assert.equal(fs.readFileSync(path.join(home, ".phonepi", "failover-pin"), "utf8").trim(), "dell");

    const move = await request(port, "/api/cluster/texting-owner", {
      method: "POST",
      headers: readHeaders(),
      body: { target: "box", confirm: true },
    });
    assert.equal(move.status, 200);
    assert.equal(move.json.textingOwner, "box");
    assert.match(move.json.pairHint, /pairs one computer/);
    assert.equal(
      fs.readFileSync(path.join(home, ".phonepi", "texting-owner"), "utf8").trim(),
      "box"
    );
    void TEST_READ_TOKEN;
  });
});
