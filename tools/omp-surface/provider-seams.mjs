#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROVIDER_DIR = "packages/server/src/server/agent/providers/omp";

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...walk(path, base));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(relative(base, path).split(sep).join("/"));
    }
  }
  return out;
}

export function readProviderFiles(root) {
  const dir = join(root, PROVIDER_DIR);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Provider directory not found: ${dir}`);
  }
  const files = {};
  for (const rel of walk(dir).sort()) files[rel] = readFileSync(join(dir, rel), "utf8");
  return files;
}

function section(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  if (start < 0) return "";
  const end = text.indexOf(endMarker, start + startMarker.length);
  return text.slice(start, end < 0 ? undefined : end);
}

function schemaBlock(text, name) {
  const marker = new RegExp(`^(?:export\\s+)?const\\s+${name}\\b`, "m");
  const match = marker.exec(text);
  if (!match) return "";
  const start = match.index;
  const rest = text.slice(start + match[0].length);
  const next = /^(?:export\s+)?(?:const|let|var|function|class|interface|type)\s+/m.exec(rest);
  return text.slice(start, next ? start + match[0].length + next.index : undefined);
}

function literals(text) {
  return [...text.matchAll(/z\.literal\("([a-zA-Z0-9_]+)"\)/g)].map((match) => match[1]);
}

function sorted(values) {
  return [...new Set(values)].sort();
}

function scanCapabilities(agentText) {
  const capabilities = {};
  for (const block of [
    section(agentText, "const OMP_CORE_CAPABILITIES", "};"),
    section(agentText, "function withOmpCapabilities", "\n}"),
  ]) {
    for (const match of block.matchAll(/^\s*([a-zA-Z][a-zA-Z0-9]*):\s*(true|false),/gm)) {
      capabilities[match[1]] = match[2] === "true";
    }
  }
  return capabilities;
}

/**
 * Derive the provider's OMP seam from source text. The output is intentionally
 * derived from the wire schemas and call sites, not a hand-kept list, so a new
 * OMP command or event that Paseo starts using shows up without an edit here.
 */
export function scanProviderTexts(fileMap) {
  const rpc = fileMap["rpc-types.ts"] ?? "";
  const commandSection = section(
    rpc,
    "export const OmpRpcCommandSchema",
    "export const OmpPromptAckSchema",
  );
  const runtimeEventSection = section(
    rpc,
    "export const OmpRuntimeEventSchema",
    "export const OmpRpcCommandSchema",
  );
  const schemaCommands = new Set(literals(commandSection));

  const eventRefs = new Set(
    [...runtimeEventSection.matchAll(/\b(Omp[A-Za-z0-9]+(?:Event|Request|Update)Schema)\b/g)].map(
      (match) => match[1],
    ),
  );
  const events = new Set();
  for (const ref of eventRefs) {
    for (const value of literals(schemaBlock(rpc, ref))) events.add(value);
  }

  const invoked = new Map();
  const unresolvedCalls = new Set();
  const addInvocation = (name, file) => {
    if (!invoked.has(name)) invoked.set(name, new Set());
    invoked.get(name).add(file);
  };
  const CALLS = /\b(?:request|requestStopWork|startRequest)\(/g;
  const CALL_WINDOW = 600;

  for (const [file, text] of Object.entries(fileMap)) {
    for (const call of text.matchAll(CALLS)) {
      const afterCall = call.index + call[0].length;
      const tail = text.slice(afterCall, afterCall + CALL_WINDOW);
      const stringForm = tail.match(/^\s*["']([a-z][a-z0-9_]*)["']/);
      if (stringForm) {
        addInvocation(stringForm[1], file);
        continue;
      }
      const objectForm = tail.match(/^\s*\{[^}]{0,500}?\btype:\s*["']([a-z][a-z0-9_]*)["']/);
      if (objectForm) {
        addInvocation(objectForm[1], file);
        continue;
      }
      const dynamicForm = tail.match(/^\s*\{[^}]{0,500}?\btype:\s*this\.#?([A-Za-z0-9_]+)/);
      if (dynamicForm) {
        const prop = dynamicForm[1];
        const constName = `DEFAULT_${prop.replace(/[A-Z]/g, (char) => `_${char}`).toUpperCase()}`;
        const resolved = text.match(
          new RegExp(`(?:const|let|readonly)\\s+${constName}\\s*[:=]\\s*["']([a-z][a-z0-9_]*)["']`),
        );
        if (resolved) addInvocation(resolved[1], file);
        else unresolvedCalls.add(`${file}:${prop}`);
      }
    }
  }

  const commands = {};
  for (const name of sorted([...schemaCommands, ...invoked.keys()])) {
    commands[name] = {
      schema: schemaCommands.has(name),
      invokedBy: sorted(invoked.get(name) ?? []),
    };
  }
  const invokedCommandCount = Object.values(commands).filter(
    (entry) => entry.invokedBy.length > 0,
  ).length;

  const cliFlags = new Set();
  for (const [file, text] of Object.entries(fileMap)) {
    if (file.endsWith("agent.test.ts")) continue;
    for (const match of text.matchAll(/["'](--[a-z0-9][a-z0-9-]*)["']/g)) cliFlags.add(match[1]);
  }

  const capabilities = scanCapabilities(fileMap["agent.ts"] ?? "");

  const switchCases = new Set();
  for (const file of ["agent.ts", "event-mapper.ts"]) {
    for (const match of (fileMap[file] ?? "").matchAll(/case "([a-z][a-z0-9_]+)":/g)) {
      switchCases.add(match[1]);
    }
  }

  const sourceSha256 = createHash("sha256")
    .update(
      Object.keys(fileMap)
        .sort()
        .map((file) => `${file}\0${fileMap[file]}`)
        .join("\0"),
    )
    .digest("hex");

  return {
    schemaVersion: 1,
    generatedBy: "tools/omp-surface/provider-seams.mjs",
    sourceDir: PROVIDER_DIR,
    sourceSha256,
    files: Object.keys(fileMap).sort(),
    invokedCommandCount,
    unresolvedCalls: sorted(unresolvedCalls),
    commands,
    events: sorted(events),
    switchCases: sorted(switchCases),
    cliFlags: sorted(cliFlags),
    capabilities,
  };
}

function parseCli(argv) {
  const opts = {
    root: process.cwd(),
    out: join(HERE, "provider-seams.json"),
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") opts.root = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--quiet") opts.quiet = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: provider-seams.mjs [--root REPO] [--out FILE] [--quiet]\n\n" +
          "Scans packages/server/src/server/agent/providers/omp and writes the\n" +
          "commands, events, CLI flags and capabilities Paseo's OMP provider uses.",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  const seam = scanProviderTexts(readProviderFiles(opts.root));
  if (seam.invokedCommandCount === 0) {
    throw new Error(
      "No invoked OMP commands found; the seam would make diff classification vacuous",
    );
  }
  writeFileSync(opts.out, `${JSON.stringify(seam, null, 2)}\n`);
  if (!opts.quiet) {
    console.log(
      JSON.stringify(
        {
          out: opts.out,
          sourceSha256: seam.sourceSha256,
          commands: Object.keys(seam.commands).length,
          invokedCommands: seam.invokedCommandCount,
          events: seam.events.length,
          cliFlags: seam.cliFlags.length,
          capabilities: Object.keys(seam.capabilities).length,
        },
        null,
        2,
      ),
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  }
}
