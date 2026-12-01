#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JsonlRpcClient, supportsProtocolV2 } from "./lib/frames.mjs";
import { shape } from "./lib/shape.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_DIR = join(HERE, "surface");
const PROBE_VERSION = "0.1.0";

/**
 * Each probe is [command, payload, timeoutMs, speculative]. Speculative
 * commands are documented or suspected OMP surface that Paseo does not yet
 * call; an error is recorded, not treated as a failure.
 */
const PROBES = [
  ["get_state", {}, 10_000, false],
  ["get_available_models", {}, 30_000, false],
  ["get_available_commands", {}, 15_000, false],
  ["get_session_stats", {}, 10_000, false],
  ["get_messages", {}, 10_000, false],
  ["get_branch_messages", {}, 5_000, false],
  ["set_auto_compaction", { enabled: false }, 5_000, false],
  ["set_fast_mode", { enabled: false }, 5_000, false],
  ["set_thinking_level", { level: "auto" }, 5_000, false],
  ["set_host_tools", { tools: [] }, 5_000, false],
  ["set_subagent_subscription", { level: "off" }, 5_000, false],
  ["get_session_lease", { sessionIds: [] }, 2_000, true],
  ["get_tree", {}, 2_000, true],
  ["get_entries", { since: 0 }, 5_000, true],
  ["get_model_picker", { query: "", limit: 5 }, 2_000, true],
  ["get_available_thinking_levels", {}, 2_000, true],
  ["set_event_filter", { events: [], messageUpdates: "delta" }, 2_000, true],
];

function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `${command} ${args.join(" ")} failed: ${error.message}\n${stderr || ""}`.trim(),
            ),
          );
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function extractVersion(text) {
  const match = text.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return match ? match[1] : null;
}

function resolveBinary(command) {
  let path = command;
  if (!command.includes("/")) {
    try {
      path = execFileSync("which", [command], { encoding: "utf8" }).trim();
    } catch {
      // Keep the bare command; the probe will report the spawn error.
    }
  }
  let sha256 = null;
  try {
    sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    // A shim or PATH entry may not be a regular file.
  }
  return { command: path, sha256 };
}

export function parseFlags(helpText) {
  const flags = new Set();
  for (const match of helpText.matchAll(/--([a-z0-9][a-z0-9-]*)/g)) flags.add(match[1]);
  return [...flags].sort();
}

function countArray(data, key) {
  if (!data || typeof data !== "object") return null;
  if (Array.isArray(data[key])) return data[key].length;
  if (Array.isArray(data)) return data.length;
  return null;
}

function errorText(response) {
  const raw =
    response?.error ??
    response?.message ??
    (response?.success === false ? "success:false without error text" : "unknown error");
  return String(raw).slice(0, 500);
}

async function readMetadata(command, profileArgs) {
  const [versionRun, helpRun] = await Promise.all([
    run(command, [...profileArgs, "--version"]),
    run(command, [...profileArgs, "--help"]),
  ]);
  return {
    binary: resolveBinary(command),
    version: extractVersion(versionRun.stdout) ?? versionRun.stdout.trim(),
    helpSha256: createHash("sha256").update(helpRun.stdout).digest("hex"),
    flags: parseFlags(helpRun.stdout),
  };
}

async function negotiateProtocol(client, ready, enabled) {
  if (!enabled || !supportsProtocolV2(ready)) return { version: null, error: null };
  try {
    const response = await client.request(
      { type: "negotiate_protocol", protocolVersion: 2 },
      5_000,
    );
    if (response.success === false) return { version: null, error: errorText(response) };
    return {
      version: response?.data?.protocolVersion ?? response?.protocolVersion ?? 2,
      error: null,
    };
  } catch (error) {
    return { version: null, error: error instanceof Error ? error.message : String(error) };
  }
}

async function probeCommands(client) {
  const commands = {};
  let modelsCount = null;
  let availableCommandsCount = null;
  let treeLeafId = null;

  for (const [name, payload, timeoutMs, speculative] of PROBES) {
    try {
      const effectivePayload =
        name === "get_entries" && treeLeafId ? { cursor: treeLeafId } : payload;
      const response = await client.request({ type: name, ...effectivePayload }, timeoutMs);
      if (name === "get_tree" && typeof response.data?.leafId === "string") {
        treeLeafId = response.data.leafId;
      }
      if (response.success === false) {
        commands[name] = { ok: false, speculative, error: errorText(response) };
        continue;
      }
      commands[name] = { ok: true, speculative, dataShape: shape(response.data) };
      if (name === "get_available_models") modelsCount = countArray(response.data, "models");
      if (name === "get_available_commands") {
        availableCommandsCount = countArray(response.data, "commands");
      }
    } catch (error) {
      commands[name] = {
        ok: false,
        speculative,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      };
    }
  }

  return { commands, modelsCount, availableCommandsCount };
}

function observedEventTypes(frames) {
  return [
    ...new Set(
      frames
        .map((frame) => frame?.type)
        .filter((type) => typeof type === "string" && type.length > 0),
    ),
  ].sort();
}

export async function probeOmp(options = {}) {
  const command = options.command ?? process.env.OMP_COMMAND ?? "omp";
  const profileArgs = options.profile ? ["--profile", options.profile] : [];
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), "omp-surface-"));
  const cleanup = !options.cwd;
  let client = null;

  try {
    const metadata = await readMetadata(command, profileArgs);
    client = new JsonlRpcClient({
      command,
      args: [...profileArgs, "--mode", "rpc-ui", "--no-session", "--no-title"],
      cwd,
      defaultTimeoutMs: options.timeoutMs ?? 30_000,
    }).start();

    const ready = await client.waitForReady(options.readyTimeoutMs ?? 30_000);
    const negotiation = await negotiateProtocol(client, ready, options.negotiate !== false);
    const { commands, modelsCount, availableCommandsCount } = await probeCommands(client);

    return {
      schemaVersion: 2,
      probe: { name: "paseo-omp-surface", version: PROBE_VERSION },
      omp: {
        command,
        version: metadata.version,
        platform: process.platform,
        arch: process.arch,
        binarySha256: metadata.binary.sha256,
      },
      cli: { helpSha256: metadata.helpSha256, flags: metadata.flags },
      handshake: {
        ready,
        negotiatedProtocolVersion: negotiation.version,
        negotiationError: negotiation.error,
      },
      commands,
      observedEvents: observedEventTypes(client.frames),
      decoderProblems: {
        count: client.problems.length,
        types: [...new Set(client.problems.map((entry) => entry.problem))].sort(),
      },
      models: { count: modelsCount },
      availableCommands: { count: availableCommandsCount },
    };
  } finally {
    if (client) await client.close();
    if (cleanup) rmSync(cwd, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  const opts = {
    command: process.env.OMP_COMMAND || "omp",
    profile: undefined,
    cwd: undefined,
    out: undefined,
    quiet: false,
    negotiate: true,
    timeoutMs: 30_000,
    readyTimeoutMs: 30_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--omp":
        opts.command = argv[++i];
        break;
      case "--profile":
        opts.profile = argv[++i];
        break;
      case "--cwd":
        opts.cwd = argv[++i];
        break;
      case "--out":
        opts.out = argv[++i];
        break;
      case "--quiet":
        opts.quiet = true;
        break;
      case "--no-negotiate":
        opts.negotiate = false;
        break;
      case "--timeout":
        opts.timeoutMs = Number(argv[++i]);
        break;
      case "--ready-timeout":
        opts.readyTimeoutMs = Number(argv[++i]);
        break;
      case "--help":
      case "-h":
        console.log(
          [
            "Usage: probe.mjs [--omp PATH] [--profile NAME] [--cwd DIR] [--out FILE]",
            "                 [--no-negotiate] [--timeout MS] [--ready-timeout MS] [--quiet]",
            "",
            "Probes a live OMP binary over its rpc-ui JSONL protocol and writes a",
            "value-free surface snapshot. The default output is",
            "tools/omp-surface/surface/surface-<version>.json.",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const snapshot = await probeOmp(opts);
  const out =
    opts.out ?? join(DEFAULT_OUT_DIR, `surface-${snapshot.omp.version || "unknown"}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(snapshot, null, 2)}\n`);
  if (!opts.quiet) {
    const okCommands = Object.values(snapshot.commands).filter((entry) => entry.ok).length;
    console.log(
      JSON.stringify(
        {
          out,
          omp: snapshot.omp.version,
          binarySha256: snapshot.omp.binarySha256,
          ready: snapshot.handshake.ready,
          negotiatedProtocolVersion: snapshot.handshake.negotiatedProtocolVersion,
          commands: `${okCommands}/${Object.keys(snapshot.commands).length} ok`,
          observedEvents: snapshot.observedEvents,
          models: snapshot.models.count,
          availableCommands: snapshot.availableCommands.count,
        },
        null,
        2,
      ),
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
