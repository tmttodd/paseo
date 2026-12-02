import test from "node:test";
import assert from "node:assert/strict";
import { probeOmp } from "../probe.mjs";

const live = process.env.OMP_LIVE === "1";

test(
  "live OMP handshake and commands answer over rpc-ui",
  {
    skip: live ? false : "set OMP_LIVE=1 to run against the installed OMP binary",
    timeout: 120_000,
  },
  async () => {
    const snapshot = await probeOmp({
      command: process.env.OMP_COMMAND || "omp",
      profile: process.env.OMP_PROFILE || undefined,
    });

    assert.equal(snapshot.schemaVersion, 2);
    assert.match(snapshot.omp.version, /^\d+\.\d+\.\d+/);
    assert.equal(snapshot.omp.platform, process.platform);
    assert.match(snapshot.omp.binarySha256, /^[0-9a-f]{64}$/);
    assert.equal(snapshot.handshake.ready.type, "ready");
    assert.ok(Array.isArray(snapshot.handshake.ready.supportedProtocolVersions));
    assert.equal(snapshot.commands.get_state.ok, true);
    assert.equal(snapshot.commands.get_available_models.ok, true);
    assert.equal(snapshot.commands.get_available_commands.ok, true);
    assert.ok(snapshot.observedEvents.includes("ready"));
    assert.ok(snapshot.observedEvents.includes("available_commands_update"));
    assert.equal(snapshot.decoderProblems.count, 0);
    assert.ok(snapshot.models.count === null || snapshot.models.count >= 1);
    assert.ok(snapshot.availableCommands.count === null || snapshot.availableCommands.count >= 1);
  },
);
