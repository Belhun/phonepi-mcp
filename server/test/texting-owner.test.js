import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";
import { parseClusterServers, readTextingOwner, readTextingOwnerRecord } from "../dist/cluster-config.js";
import {
  PAIR_HINT,
  applyIncomingOwnerRecord,
  applyLocalTextingOwner,
  reconcileOwnerRecord,
  assertExclusiveOwner,
  hasBridgeStopMethod,
  mayStartLocalBridge,
  pidCmdlineLooksLikeBridge,
  planTextingTransfer,
  requireConfirm,
  stopLocalBridge,
} from "../dist/texting-owner.js";
import { nextOwnerEpoch } from "../dist/cluster-config.js";

const config = {
  source: "test",
  selfId: "hp",
  servers: parseClusterServers({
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
  }),
};

test("texting transfer refuses to run without confirm: true", () => {
  assert.equal(requireConfirm({}).ok, false);
  assert.equal(requireConfirm({ confirm: true }).ok, true);
  const denied = planTextingTransfer({
    target: "dell",
    config,
    running: ["hp"],
    confirm: false,
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /--confirm/);
});

test("exactly one texting owner: stop the others, start the target, surface pairing", () => {
  const exclusive = assertExclusiveOwner(["hp"]);
  assert.equal(exclusive.ok, true);
  assert.equal(exclusive.conflict, false);

  const conflict = assertExclusiveOwner(["hp", "box"]);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.deepEqual(conflict.running.sort(), ["box", "hp"]);

  const planned = planTextingTransfer({
    target: "dell",
    config,
    running: ["hp", "box"],
    confirm: true,
  });
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.value.stop.sort(), ["box", "hp"]);
  assert.deepEqual(planned.value.start, ["dell"]);
  assert.equal(planned.value.pairHint, PAIR_HINT);
  assert.match(planned.value.pairHint, /pairs one computer/);
});

test("moving ownership onto the current owner is a no-op start/stop", () => {
  const planned = planTextingTransfer({
    target: "hp",
    config,
    running: ["hp"],
    confirm: true,
  });
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.value.stop, []);
  assert.deepEqual(planned.value.start, []);
  assert.equal(planned.value.alreadyOwner, true);
});

test("applyLocalTextingOwner writes the owner file and stops the local bridge", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-owner-"));
  const env = { HOME: home };
  const events = [];
  const result = await applyLocalTextingOwner({
    target: "dell",
    config,
    running: ["hp"],
    confirm: true,
    env,
    inspect: () => ({
      installed: true,
      enabled: false,
      paired: true,
      connected: false,
    }),
    stopBridge: () => {
      events.push("stop");
    },
    startBridge: () => {
      events.push("start");
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(events, ["stop"]);
  assert.equal(readTextingOwner(config.servers, env), "dell");
  assert.equal(readTextingOwnerRecord(config.servers, env).epoch, 1);
  assert.match(result.pairHint, /pair/i);
});

test("owner epoch fences stale and split writes", () => {
  const accepted = applyIncomingOwnerRecord({ owner: "hp", epoch: 3 }, { owner: "dell", epoch: 4 });
  assert.equal(accepted.ok, true);
  const stale = applyIncomingOwnerRecord({ owner: "hp", epoch: 5 }, { owner: "dell", epoch: 4 });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 409);
  const split = applyIncomingOwnerRecord({ owner: "hp", epoch: 4 }, { owner: "dell", epoch: 4 });
  assert.equal(split.ok, false);
  assert.equal(split.status, 409);
});

test("bridge start is refused when this machine is not the owner", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-owner-"));
  const env = { HOME: home };
  assert.equal(mayStartLocalBridge("hp", env, config.servers), false);
});

test("incoming epoch more than 1000 ahead of local is refused", () => {
  const jump = applyIncomingOwnerRecord({ owner: "hp", epoch: 2 }, { owner: "dell", epoch: 2002 });
  assert.equal(jump.ok, false);
  assert.equal(jump.status, 409);
});

test("next owner epoch is max(local, peers)+1", () => {
  assert.equal(nextOwnerEpoch(3, [1, 9, 4]), 10);
  assert.equal(nextOwnerEpoch(0, []), 1);
});

test("reconcile prefers the highest peer epoch over a stale local file", () => {
  const reconciled = reconcileOwnerRecord({ owner: "box", epoch: 1 }, [
    { textingOwner: "hp", textingEpoch: 4 },
    { error: "unreachable" },
  ]);
  assert.equal(reconciled.owner, "hp");
  assert.equal(reconciled.epoch, 4);
});

test("stop fails loudly when no stop method is configured", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-owner-"));
  const env = { HOME: home };
  assert.equal(hasBridgeStopMethod(env), false);
  await assert.rejects(() => stopLocalBridge(env), /no bridge stop method/);
  assert.equal(pidCmdlineLooksLikeBridge(process.pid), false);
  const result = await applyLocalTextingOwner({
    target: "dell",
    config,
    running: ["hp"],
    confirm: true,
    env,
  });
  assert.equal(result.ok, false);
  assert.equal(readTextingOwner(config.servers, env), null);
});

test("owner file is not written if the bridge start fails", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phonepi-owner-"));
  const env = { HOME: home };
  const result = await applyLocalTextingOwner({
    target: "hp",
    config,
    running: [],
    confirm: true,
    env,
    startBridge: () => {
      throw new Error("boom");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(readTextingOwner(config.servers, env), null);
});
