import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CLUSTER_CONFIG_ENV,
  ClusterConfigError,
  DEFAULT_CLUSTER_SERVERS,
  failoverOrder,
  loadClusterConfig,
  ownHostAllowlist,
  parseClusterServers,
  parsePinTarget,
  resolveSelfId,
  roleFor,
} from "../dist/cluster-config.js";

const VALID = {
  servers: [
    {
      id: "hp",
      name: "HP",
      tailscaleName: "hp1.tailcbcc46.ts.net",
      tailscaleIp: "100.108.138.113",
      httpPort: 11043,
      wsPort: 11041,
    },
    {
      id: "dell",
      name: "Dell",
      tailscaleName: "dell-mini-pc.tailcbcc46.ts.net",
      tailscaleIp: "100.79.4.36",
      httpPort: 11043,
      wsPort: 11041,
    },
    {
      id: "box",
      name: "Box",
      tailscaleName: "grokbot-box.tailcbcc46.ts.net",
      httpPort: 11045,
      wsPort: 11041,
    },
  ],
};

test("parses the default HP > Dell > box list", () => {
  const servers = parseClusterServers(VALID);
  assert.deepEqual(failoverOrder(servers), ["hp", "dell", "box"]);
  assert.equal(roleFor(servers, "hp"), "primary");
  assert.equal(roleFor(servers, "dell"), "standby");
  assert.equal(roleFor(servers, "box"), "fallback");
  assert.equal(servers[2].tailscaleIp, null);
  assert.equal(servers[2].httpPort, 11045);
});

test("rejects secrets-looking fields, bad ids, and public IPs", () => {
  assert.throws(
    () => parseClusterServers({ servers: [] }),
    ClusterConfigError
  );
  assert.throws(
    () =>
      parseClusterServers({
        servers: [{ ...VALID.servers[0], id: "HP" }],
      }),
    /id is invalid/i
  );
  assert.throws(
    () =>
      parseClusterServers({
        servers: [
          { ...VALID.servers[0] },
          { ...VALID.servers[0], tailscaleName: "hp1.tailcbcc46.ts.net" },
        ],
      }),
    /duplicate/
  );
  assert.throws(
    () =>
      parseClusterServers({
        servers: [{ ...VALID.servers[0], tailscaleIp: "8.8.8.8" }],
      }),
    /Tailscale/
  );
  assert.throws(
    () =>
      parseClusterServers({
        servers: [{ ...VALID.servers[0], tailscaleName: "evil.example" }],
      }),
    /MagicDNS/
  );
  assert.throws(
    () =>
      parseClusterServers({
        servers: [{ ...VALID.servers[0], tailscaleName: "hp1.other.ts.net" }],
      }),
    /tailcbcc46/
  );
});

test("host allowlist is this server only", () => {
  const servers = parseClusterServers(VALID);
  assert.deepEqual(ownHostAllowlist({ servers, selfId: "hp", source: "test" }), [
    "hp1.tailcbcc46.ts.net",
    "100.108.138.113",
  ]);
  assert.deepEqual(ownHostAllowlist({ servers, selfId: "box", source: "test" }), [
    "grokbot-box.tailcbcc46.ts.net",
  ]);
  assert.deepEqual(ownHostAllowlist({ servers, selfId: null, source: "test" }), []);
});

test("pin target is hp|dell|box|auto", () => {
  const servers = parseClusterServers(VALID);
  assert.equal(parsePinTarget("hp", servers), "hp");
  assert.equal(parsePinTarget("DELL", servers), "dell");
  assert.equal(parsePinTarget("box", servers), "box");
  assert.equal(parsePinTarget("auto", servers), "auto");
  assert.equal(parsePinTarget("", servers), null);
  assert.equal(parsePinTarget("other", servers), null);
});

test("self id requires PHONEPI_SERVER_ID and fails closed", () => {
  const servers = parseClusterServers(VALID);
  assert.equal(resolveSelfId(servers, { PHONEPI_SERVER_ID: "dell" }), "dell");
  assert.equal(resolveSelfId(servers, {}), null);
  assert.equal(resolveSelfId(servers, { PHONEPI_SERVER_ID: "mystery" }), null);
});

test("loadClusterConfig uses PHONEPI_CLUSTER_CONFIG then built-in", () => {
  const missing = path.join(os.tmpdir(), "phonepi-no-such-cluster.json");
  const loaded = loadClusterConfig(
    { [CLUSTER_CONFIG_ENV]: missing, HOME: os.tmpdir() },
    {
      readFile: () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
    }
  );
  assert.equal(loaded.source, "built-in");
  assert.deepEqual(
    loaded.servers.map((s) => s.id),
    DEFAULT_CLUSTER_SERVERS.map((s) => s.id)
  );
  assert.equal(loaded.selfId, null);

  const fromMem = loadClusterConfig(
    { [CLUSTER_CONFIG_ENV]: "/virtual/cluster.json", PHONEPI_SERVER_ID: "box" },
    {
      readFile: (file) => {
        if (file === "/virtual/cluster.json") return JSON.stringify(VALID);
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
    }
  );
  assert.equal(fromMem.selfId, "box");
  assert.equal(fromMem.source, "/virtual/cluster.json");
  assert.equal(fromMem.servers[1].id, "dell");
});
