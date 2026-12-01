import test from "node:test";
import assert from "node:assert/strict";
import { diffSnapshots } from "../diff.mjs";

function snapshot(overrides = {}) {
  return {
    schemaVersion: 2,
    omp: { version: "19.4.0", ...overrides.omp },
    cli: { flags: ["mode", "model", "session", "no-session"], ...overrides.cli },
    handshake: {
      ready: {
        type: "ready",
        protocolVersion: 1,
        supportedProtocolVersions: [1, 2],
        maxFrameBytes: 1048576,
        maxReassembledFrameBytes: 67108864,
        supportsBashExcludeFromContext: true,
        ...overrides.ready,
      },
      negotiatedProtocolVersion: 2,
      negotiationError: null,
      ...overrides.handshake,
    },
    commands: {
      get_state: {
        ok: true,
        dataShape: {
          type: "object",
          keys: ["goal", "model", "sessionId"],
          fields: {
            goal: "any",
            model: { type: "object" },
            sessionId: { type: "string" },
          },
        },
      },
      get_messages: {
        ok: true,
        dataShape: {
          type: "object",
          keys: ["messages"],
          fields: { messages: { type: "array" } },
        },
      },
      get_available_models: {
        ok: true,
        dataShape: {
          type: "object",
          keys: ["models"],
          fields: { models: { type: "array" } },
        },
      },
      legacy_command: { ok: true, dataShape: "null" },
      ...overrides.commands,
    },
    observedEvents: overrides.observedEvents ?? ["ready", "extension_ui_request", "model_changed"],
    decoderProblems: overrides.decoderProblems ?? { count: 0, types: [] },
    models: { count: 4, ...overrides.models },
    availableCommands: { count: 12, ...overrides.availableCommands },
  };
}

const seam = {
  schemaVersion: 1,
  sourceSha256: "fixture",
  commands: {
    get_state: { schema: true, invokedBy: ["cli-runtime.ts"] },
    get_messages: { schema: true, invokedBy: ["cli-runtime.ts"] },
    get_available_models: { schema: true, invokedBy: ["cli-runtime.ts"] },
  },
  events: ["ready", "model_changed"],
  cliFlags: ["--mode", "--model", "--session", "--no-session"],
  capabilities: { supportsStreaming: true },
};

test("identical snapshots produce no changes or breaking seams", () => {
  const diff = diffSnapshots(snapshot(), snapshot(), seam);
  assert.deepEqual(diff.breaking, []);
  assert.deepEqual(diff.commands.added, []);
  assert.deepEqual(diff.commands.removed, []);
  assert.deepEqual(diff.commands.changed, []);
  assert.deepEqual(diff.events.added, []);
  assert.deepEqual(diff.events.removed, []);
});

test("an unused command removed is a warning, not a breaking seam", () => {
  const next = snapshot();
  delete next.commands.legacy_command;
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.deepEqual(diff.commands.removed, ["legacy_command"]);
  assert.equal(diff.breaking.length, 0);
  assert.equal(
    diff.warnings.some((line) => line.includes("legacy_command")),
    true,
  );
});

test("a seam command removed is breaking", () => {
  const next = snapshot();
  delete next.commands.get_state;
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(
    diff.breaking.some((line) => line.includes("get_state")),
    true,
  );
  assert.deepEqual(
    diff.seam.missingCommands.map((entry) => entry.name),
    ["get_state"],
  );
});

test("a seam command that starts failing is breaking", () => {
  const next = snapshot({
    commands: { get_state: { ok: false, error: "unknown command" } },
  });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(
    diff.breaking.some((line) => line.includes("started failing")),
    true,
  );
});

test("a seam command field type change is breaking", () => {
  const next = snapshot({
    commands: {
      get_state: {
        ok: true,
        dataShape: {
          type: "object",
          keys: ["goal", "model", "sessionId"],
          fields: {
            goal: "any",
            model: { type: "string" },
            sessionId: { type: "string" },
          },
        },
      },
    },
  });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(
    diff.breaking.some((line) => line.includes("field `model` type changed")),
    true,
  );
});

test("an optional state field becoming populated is not breaking", () => {
  const next = snapshot({
    commands: {
      get_state: {
        ok: true,
        dataShape: {
          type: "object",
          keys: ["goal", "model", "sessionId"],
          fields: {
            goal: { type: "object" },
            model: { type: "object" },
            sessionId: { type: "string" },
          },
        },
      },
    },
  });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(diff.breaking.length, 0);
  assert.equal(
    diff.commands.changed.some((change) => change.name === "get_state"),
    false,
  );
});

test("a seam command added response key is a warning, not breaking", () => {
  const next = snapshot({
    commands: {
      get_state: {
        ok: true,
        dataShape: {
          type: "object",
          keys: ["goal", "model", "newField", "sessionId"],
          fields: {
            goal: "any",
            model: { type: "object" },
            newField: { type: "boolean" },
            sessionId: { type: "string" },
          },
        },
      },
    },
  });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(diff.breaking.length, 0);
  assert.deepEqual(diff.seam.shapeKeyChanges, [
    {
      name: "get_state",
      addedKeys: ["newField"],
      removedKeys: [],
      invokedBy: ["cli-runtime.ts"],
    },
  ]);
  assert.equal(
    diff.warnings.some((line) => line.includes("newField")),
    true,
  );
});

test("a seam event disappearing is breaking", () => {
  const next = snapshot({ observedEvents: ["ready", "extension_ui_request"] });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.deepEqual(diff.seam.missingEvents, ["model_changed"]);
  assert.equal(
    diff.breaking.some((line) => line.includes("model_changed")),
    true,
  );
});

test("an ambient extension event disappearing is a warning", () => {
  const withNotice = { ...seam, events: [...seam.events, "notice"] };
  const prev = snapshot({
    observedEvents: ["ready", "extension_ui_request", "model_changed", "notice"],
  });
  const next = snapshot({
    observedEvents: ["ready", "extension_ui_request", "model_changed"],
  });
  const diff = diffSnapshots(prev, next, withNotice);
  assert.equal(diff.breaking.length, 0);
  assert.deepEqual(diff.seam.ambientEvents, ["notice"]);
  assert.equal(
    diff.warnings.some((line) => line.includes("ambient extension event")),
    true,
  );
});

test("a decoder problem is breaking", () => {
  const next = snapshot({ decoderProblems: { count: 1, types: ["invalid-chunk"] } });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(
    diff.breaking.some((line) => line.includes("frame decoder reported")),
    true,
  );
});

test("a snapshot schema version mismatch is rejected", () => {
  const next = { ...snapshot(), schemaVersion: 3 };
  assert.throws(() => diffSnapshots(snapshot(), next, seam), /schemaVersion mismatch/i);
});

test("a seam CLI flag disappearing is breaking", () => {
  const next = snapshot({ cli: { flags: ["mode", "session", "no-session"] } });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.deepEqual(diff.seam.removedCliFlags, ["--model"]);
  assert.equal(
    diff.breaking.some((line) => line.includes("--model")),
    true,
  );
});

test("protocol v2 disappearing is breaking", () => {
  const next = snapshot({ ready: { supportedProtocolVersions: [1] } });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(
    diff.breaking.some((line) => line.includes("protocol v2")),
    true,
  );
});

test("frame limit drift is a warning because v1 still works", () => {
  const next = snapshot({ ready: { maxFrameBytes: 2 * 1024 * 1024 } });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.equal(diff.breaking.length, 0);
  assert.equal(
    diff.warnings.some((line) => line.includes("frame limits")),
    true,
  );
});

test("a seam command the probe cannot safely call is unprobed, not breaking", () => {
  const withPrompt = {
    ...seam,
    commands: {
      ...seam.commands,
      prompt: { schema: true, invokedBy: ["cli-runtime.ts"] },
    },
  };
  const diff = diffSnapshots(snapshot(), snapshot(), withPrompt);
  assert.equal(diff.breaking.length, 0);
  assert.deepEqual(
    diff.seam.unprobedCommands.map((entry) => entry.name),
    ["prompt"],
  );
  assert.equal(diff.seam.commandCount, 4);
  assert.equal(diff.seam.probedCommandCount, 3);
});

test("a seam with no invoked commands is rejected as vacuous", () => {
  assert.throws(
    () => diffSnapshots(snapshot(), snapshot(), { ...seam, commands: {} }),
    /no invoked commands/i,
  );
});

test("a new command is reported as added without breaking", () => {
  const next = snapshot({ commands: { get_tree: { ok: true, dataShape: { type: "object" } } } });
  const diff = diffSnapshots(snapshot(), next, seam);
  assert.deepEqual(diff.commands.added, ["get_tree"]);
  assert.equal(diff.breaking.length, 0);
});
