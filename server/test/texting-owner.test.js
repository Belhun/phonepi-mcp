import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";
import { parseClusterServers, readTextingOwner } from "../dist/cluster-config.js";
import {
  PAIR_HINT,
  applyLocalTextingOwner,
  assertExclusiveOwner,
  planTextingTransfer,
  requireConfirm,
} from "../dist/texting-owner.js";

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
  assert.match(result.pairHint, /pair/i);
});
