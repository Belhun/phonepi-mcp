import assert from "node:assert/strict";
import test from "node:test";
import { parseClusterServers, roleFor } from "../dist/cluster-config.js";
import {
  aggregateCluster,
  emptyBridge,
  localStatus,
  parsePeerStatus,
  pickActive,
  serverVersion,
  textingOwnersFromStatus,
} from "../dist/cluster-status.js";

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
const order = ["hp", "dell", "box"];
const health = (rows) =>
  rows.map(([id, up, phoneConnected]) => ({ id, up, phoneConnected }));

test("auto failover prefers HP, then Dell, then box", () => {
  const phoneOnHp = pickActive(
    health([
      ["hp", true, true],
      ["dell", true, false],
      ["box", true, false],
    ]),
    order,
    "auto",
    null
  );
  assert.equal(phoneOnHp.active, "hp");
  assert.match(phoneOnHp.reason, /phone is on hp/);

  const phoneOnDell = pickActive(
    health([
      ["hp", false, false],
      ["dell", true, true],
      ["box", true, false],
    ]),
    order,
    "auto",
    "hp"
  );
  assert.equal(phoneOnDell.active, "dell");
  assert.equal(phoneOnDell.sticky, "dell");

  const phoneOnBox = pickActive(
    health([
      ["hp", false, false],
      ["dell", false, false],
      ["box", true, true],
    ]),
    order,
    "auto",
    null
  );
  assert.equal(phoneOnBox.active, "box");

  const hpDownDellUp = pickActive(
    health([
      ["hp", false, false],
      ["dell", true, false],
      ["box", true, false],
    ]),
    order,
    "auto",
    null
  );
  assert.equal(hpDownDellUp.active, "dell");

  const onlyBox = pickActive(
    health([
      ["hp", false, false],
      ["dell", false, false],
      ["box", true, false],
    ]),
    order,
    "auto",
    null
  );
  assert.equal(onlyBox.active, "box");
});

test("pin wins while the pinned server is up, else auto order", () => {
  const pinnedDell = pickActive(
    health([
      ["hp", true, true],
      ["dell", true, false],
      ["box", true, false],
    ]),
    order,
    "dell",
    "hp"
  );
  assert.equal(pinnedDell.active, "dell");
  assert.match(pinnedDell.reason, /pinned to dell/);

  const pinnedDown = pickActive(
    health([
      ["hp", true, false],
      ["dell", false, false],
      ["box", true, true],
    ]),
    order,
    "dell",
    null
  );
  assert.equal(pinnedDown.active, "box");
});

test("sticky last-phone server is used when the phone is on none", () => {
  const sticky = pickActive(
    health([
      ["hp", true, false],
      ["dell", true, false],
      ["box", true, false],
    ]),
    order,
    "auto",
    "dell"
  );
  assert.equal(sticky.active, "dell");
  assert.match(sticky.reason, /last on dell/);
});

test("local status reports version, role, and texting owner", () => {
  const status = localStatus({
    config: { servers, selfId: "dell", source: "test" },
    phoneConnected: false,
    wsListening: true,
    bridge: emptyBridge(),
    pin: "auto",
    textingOwner: "hp",
    version: "1.0.30",
    commit: "abc1234",
    nowMs: Date.now(),
  });
  assert.equal(status.id, "dell");
  assert.equal(status.role, "standby");
  assert.equal(status.version, "1.0.30");
  assert.equal(status.buildCommit, "abc1234");
  assert.equal(status.self, true);
  assert.equal(status.textingOwner, "hp");
  assert.equal(status.up, true);
  assert.equal(serverVersion().length > 0, true);
});

test("aggregation fills unreachable peers and flags a texting conflict", () => {
  const local = localStatus({
    config: { servers, selfId: "hp", source: "test" },
    phoneConnected: true,
    wsListening: true,
    bridge: { installed: true, enabled: true, paired: true, connected: true },
    pin: "auto",
    textingOwner: "hp",
    version: "1.0.30",
    commit: "deadbee",
  });
  const dell = {
    ...local,
    id: "dell",
    name: "Dell",
    role: roleFor(servers, "dell"),
    self: false,
    phoneConnected: false,
    bridge: { installed: true, enabled: true, paired: true, connected: true },
    textingOwner: "hp",
  };
  const snapshot = aggregateCluster({
    config: { servers, selfId: "hp", source: "test" },
    local,
    peers: [dell],
    pin: "auto",
    sticky: null,
    now: new Date("2026-12-05T00:00:00.000Z"),
  });
  assert.equal(snapshot.servers.length, 3);
  assert.equal(snapshot.servers[2].id, "box");
  assert.equal(snapshot.servers[2].error, "unreachable");
  assert.equal(snapshot.active, "hp");
  assert.equal(snapshot.textingOwner, "hp");
  assert.equal(snapshot.textingConflict, true);
  const owners = textingOwnersFromStatus(snapshot.servers);
  assert.deepEqual(owners.running.sort(), ["dell", "hp"]);
  assert.equal(owners.conflict, true);
});

test("intended texting owner follows the highest epoch, not list order", () => {
  const owners = textingOwnersFromStatus([
    {
      id: "hp",
      bridge: emptyBridge(),
      textingOwner: "hp",
      textingEpoch: 1,
    },
    {
      id: "box",
      bridge: emptyBridge(),
      textingOwner: "box",
      textingEpoch: 7,
    },
  ]);
  assert.equal(owners.intended, "box");
});

test("peer-reported id cannot replace a configured server row", () => {
  const local = localStatus({
    config: { servers, selfId: "hp", source: "test" },
    phoneConnected: true,
    wsListening: true,
    bridge: emptyBridge(),
    pin: "auto",
    textingOwner: "hp",
    version: "1.0.30",
    commit: "deadbee",
  });
  const spoofed = parsePeerStatus(
    { ...local, id: "hp", up: true, phoneConnected: true },
    servers[1],
    servers
  );
  const snapshot = aggregateCluster({
    config: { servers, selfId: "hp", source: "test" },
    local,
    peers: [spoofed],
    pin: "auto",
    sticky: null,
    now: new Date("2026-12-05T00:00:00.000Z"),
  });
  assert.equal(snapshot.servers[0].id, "hp");
  assert.equal(snapshot.servers[0].self, true);
  assert.equal(snapshot.servers[1].id, "dell");
  assert.equal(snapshot.servers[1].self, false);
});
