import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readProviderFiles, scanProviderTexts } from "../provider-seams.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const COMMANDS_CONST = `const DEFAULT_COMMANDS_RPC_NAME = "get_available_commands";`;
const fixture = {
  "rpc-types.ts": `
export const OmpAgentSessionEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agent_start") }),
  z.object({ type: z.literal("model_changed") }),
]);
const OmpNestedEventSchema = z.object({ type: z.literal("nested_event") });
const OmpLeakedEventSchema = z.object({ type: z.literal("leaked_event") });
export const OmpRuntimeEventSchema = z.discriminatedUnion("type", [
  ...OmpAgentSessionEventSchema.options,
  OmpExtensionUiRequestSchema,
  OmpNestedEventSchema,
  z.object({ type: z.literal("command_output") }),
  OmpRpcHostToolCallRequestSchema,
]);
export const OmpExtensionUiRequestSchema = z.object({ type: z.literal("extension_ui_request") });
export const OmpRpcHostToolCallRequestSchema = z.object({ type: z.literal("host_tool_call") });
export const OmpRpcCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("get_state") }),
  z.object({ type: z.literal("get_messages") }),
]);
export const OmpPromptAckSchema = z.object({});
`,
  "cli-runtime.ts": `
${COMMANDS_CONST}
await this.request({ type: "get_state" });
await this.requestStopWork({ type: "get_messages" });
await this.request({ type: this.commandsRpcName });
`,
  "agent.ts": `
const OMP_CORE_CAPABILITIES = {
  supportsStreaming: true,
  supportsRewindFiles: false,
};
function withOmpCapabilities() {
  return {
    ...OMP_CORE_CAPABILITIES,
    supportsMcpServers: true,
    supportsNativePaseoTools: true,
  };
}
switch (event.type) {
  case "agent_start":
    break;
  case "model_changed":
    break;
}
`,
  "runtime.ts": `
argv.push("--mode", "--model", "--no-session");
`,
  "provider-config.ts": `
return { extraArgs: ["--approval-mode", "--thinking"] };
`,
};

test("scanner derives commands, events, flags, and capabilities from source", () => {
  const seam = scanProviderTexts(fixture);
  assert.deepEqual(Object.keys(seam.commands), [
    "get_available_commands",
    "get_messages",
    "get_state",
  ]);
  assert.equal(seam.commands.get_state.schema, true);
  assert.deepEqual(seam.commands.get_state.invokedBy, ["cli-runtime.ts"]);
  assert.equal(seam.commands.get_messages.schema, true);
  assert.deepEqual(seam.commands.get_messages.invokedBy, ["cli-runtime.ts"]);
  assert.equal(seam.commands.get_available_commands.schema, false);
  assert.deepEqual(seam.commands.get_available_commands.invokedBy, ["cli-runtime.ts"]);
  assert.equal(seam.invokedCommandCount, 3);
  assert.deepEqual(seam.unresolvedCalls, []);

  assert.deepEqual(seam.events, [
    "agent_start",
    "command_output",
    "extension_ui_request",
    "host_tool_call",
    "model_changed",
    "nested_event",
  ]);
  assert.equal(seam.events.includes("leaked_event"), false);
  assert.deepEqual(seam.cliFlags, [
    "--approval-mode",
    "--mode",
    "--model",
    "--no-session",
    "--thinking",
  ]);
  assert.deepEqual(seam.capabilities, {
    supportsMcpServers: true,
    supportsNativePaseoTools: true,
    supportsRewindFiles: false,
    supportsStreaming: true,
  });
  assert.deepEqual(seam.switchCases, ["agent_start", "model_changed"]);
  assert.match(seam.sourceSha256, /^[0-9a-f]{64}$/);
});

test("scanner keeps schema-only commands visible but not invoked", () => {
  const seam = scanProviderTexts({
    ...fixture,
    "cli-runtime.ts": `await this.request("get_state");`,
  });
  assert.deepEqual(seam.commands.get_messages.invokedBy, []);
  assert.equal(seam.commands.get_messages.schema, true);
});

test("scanner resolves a private commands field", () => {
  const seam = scanProviderTexts({
    ...fixture,
    "cli-runtime.ts": `${COMMANDS_CONST}
await this.request({ type: this.#commandsRpcName });
`,
  });
  assert.deepEqual(seam.commands.get_available_commands.invokedBy, ["cli-runtime.ts"]);
  assert.equal(seam.unresolvedCalls.length, 0);
  assert.equal(seam.invokedCommandCount, 1);
});

test("scanner includes a call-site command even when the schema lags", () => {
  const seam = scanProviderTexts({
    ...fixture,
    "cli-runtime.ts": `await this.request("get_session_lease");`,
  });
  assert.equal(seam.commands.get_session_lease.schema, false);
  assert.deepEqual(seam.commands.get_session_lease.invokedBy, ["cli-runtime.ts"]);
});

test("committed seam manifest matches the provider source", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../provider-seams.json", import.meta.url), "utf8"),
  );
  const live = scanProviderTexts(readProviderFiles(ROOT));

  assert.equal(manifest.sourceSha256, live.sourceSha256);
  assert.deepEqual(manifest.commands, live.commands);
  assert.deepEqual(manifest.events, live.events);
  assert.deepEqual(manifest.switchCases, live.switchCases);
  assert.deepEqual(manifest.cliFlags, live.cliFlags);
  assert.deepEqual(manifest.capabilities, live.capabilities);
});
