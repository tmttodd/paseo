#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sameShape } from "./lib/shape.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// These frames depend on installed host extensions, not only on OMP's core
// protocol. A missing one is a warning; a missing core agent event is breaking.
const AMBIENT_EVENTS = new Set(["available_commands_update", "extension_ui_request", "notice"]);

function byName(items) {
  return [...new Set(items)].sort();
}

function normalizeFlag(flag) {
  return flag.startsWith("--") ? flag : `--${flag}`;
}

function typeMatches(before, after) {
  if (before === "any" || after === "any") return true;
  return sameShape(before, after);
}

function keyDiff(before, after) {
  const beforeKeys = new Set(before.keys ?? []);
  const afterKeys = new Set(after.keys ?? []);
  const addedKeys = [...afterKeys].filter((candidate) => !beforeKeys.has(candidate)).sort();
  const removedKeys = [...beforeKeys].filter((candidate) => !afterKeys.has(candidate)).sort();
  const commonKeys = [...beforeKeys].filter((candidate) => afterKeys.has(candidate)).sort();
  return { beforeKeys, afterKeys, addedKeys, removedKeys, commonKeys };
}

function shapeDiff(before, after) {
  if (before === "any" || after === "any") {
    return { changed: false, addedKeys: [], removedKeys: [], typeChanges: [] };
  }
  if (!before || !after || before.type !== "object" || after.type !== "object") {
    const changed = !sameShape(before, after);
    return {
      changed,
      addedKeys: [],
      removedKeys: [],
      typeChanges: changed
        ? [
            {
              key: "<root>",
              before: before?.type ?? before,
              after: after?.type ?? after,
            },
          ]
        : [],
    };
  }

  const { addedKeys, removedKeys, commonKeys } = keyDiff(before, after);
  const typeChanges = commonKeys
    .filter((candidate) => !typeMatches(before.fields?.[candidate], after.fields?.[candidate]))
    .map((candidate) => ({
      key: candidate,
      before: before.fields?.[candidate]?.type ?? before.fields?.[candidate],
      after: after.fields?.[candidate]?.type ?? after.fields?.[candidate],
    }));

  return {
    changed: addedKeys.length > 0 || removedKeys.length > 0 || typeChanges.length > 0,
    addedKeys,
    removedKeys,
    typeChanges,
  };
}

function handshakeFields(handshake) {
  const ready = handshake?.ready ?? {};
  return {
    protocolVersion: ready.protocolVersion,
    supportedProtocolVersions: ready.supportedProtocolVersions,
    maxFrameBytes: ready.maxFrameBytes,
    maxReassembledFrameBytes: ready.maxReassembledFrameBytes,
    supportsBashExcludeFromContext: ready.supportsBashExcludeFromContext,
    negotiatedProtocolVersion: handshake?.negotiatedProtocolVersion,
  };
}

function diffHandshake(prev, next) {
  const before = handshakeFields(prev);
  const after = handshakeFields(next);
  const changed = {};
  for (const key of Object.keys(before)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      changed[key] = { before: before[key], after: after[key] };
    }
  }
  return { before, after, changed };
}

function diffCommands(prevCommands, nextCommands) {
  const commands = { added: [], removed: [], changed: [], unchanged: [] };
  for (const name of byName([...Object.keys(prevCommands), ...Object.keys(nextCommands)])) {
    const before = prevCommands[name];
    const after = nextCommands[name];
    if (!before) {
      commands.added.push(name);
      continue;
    }
    if (!after) {
      commands.removed.push(name);
      continue;
    }
    const shape = shapeDiff(before.dataShape, after.dataShape);
    const okChanged = Boolean(before.ok) !== Boolean(after.ok);
    if (shape.changed || okChanged) {
      commands.changed.push({
        name,
        fromOk: Boolean(before.ok),
        toOk: Boolean(after.ok),
        shapeChanged: shape.changed,
        addedKeys: shape.addedKeys,
        removedKeys: shape.removedKeys,
        typeChanges: shape.typeChanges,
        beforeError: before.error,
        afterError: after.error,
      });
    } else {
      commands.unchanged.push(name);
    }
  }
  return commands;
}

function diffEvents(prev, next) {
  const before = new Set(prev.observedEvents ?? []);
  const after = new Set(next.observedEvents ?? []);
  return {
    added: byName([...after].filter((event) => !before.has(event))),
    removed: byName([...before].filter((event) => !after.has(event))),
  };
}

function diffFlags(prev, next) {
  const before = new Set((prev.cli?.flags ?? []).map(normalizeFlag));
  const after = new Set((next.cli?.flags ?? []).map(normalizeFlag));
  return {
    set: { before, after },
    added: byName([...after].filter((flag) => !before.has(flag))),
    removed: byName([...before].filter((flag) => !after.has(flag))),
  };
}

function countState(prev, next) {
  return {
    before: prev ?? null,
    after: next ?? null,
    changed: (prev ?? null) !== (next ?? null),
  };
}

function collectWarnings(commands, events) {
  const warnings = [];
  if (commands.removed.length > 0) {
    warnings.push(`probed commands removed: ${commands.removed.join(", ")}`);
  }
  if (events.removed.length > 0) {
    warnings.push(`observed events removed: ${events.removed.join(", ")}`);
  }
  return warnings;
}

function seamCommandEntries(seam) {
  return Object.entries(seam?.commands ?? {}).filter(
    ([, entry]) => entry && Array.isArray(entry.invokedBy) && entry.invokedBy.length > 0,
  );
}

function assertSnapshotSchema(prev, next) {
  if (prev.schemaVersion !== next.schemaVersion) {
    throw new Error(
      `Snapshot schemaVersion mismatch: ${prev.schemaVersion} vs ${next.schemaVersion}; regenerate the baseline with probe.mjs`,
    );
  }
}

function assertSeam(seam) {
  if (seam && seamCommandEntries(seam).length === 0) {
    throw new Error(
      "Seam has no invoked commands; breaking-change classification would be vacuous",
    );
  }
}

function diffDecoderProblems(prev, next, breaking, warnings) {
  const before = prev.decoderProblems ?? { count: 0, types: [] };
  const after = next.decoderProblems ?? { count: 0, types: [] };
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (after.count > before.count) {
    breaking.push(
      `frame decoder reported ${after.count} problem(s): ${after.types.join(", ") || "unknown"}`,
    );
  } else if (changed && after.count > 0) {
    warnings.push(`frame decoder problem set changed: ${after.types.join(", ") || "unknown"}`);
  }
  return { before, after, changed };
}

function classifySeamCommands({ prevCommands, nextCommands, seam, breaking, warnings }) {
  const missingCommands = [];
  const erroredCommands = [];
  const shapeTypeChanges = [];
  const shapeKeyChanges = [];
  const unprobedCommands = [];

  for (const [name, entry] of seamCommandEntries(seam)) {
    const before = prevCommands[name];
    const after = nextCommands[name];
    if (!after) {
      if (before) {
        missingCommands.push({ name, invokedBy: entry.invokedBy });
        breaking.push(`command \`${name}\` removed (used by ${entry.invokedBy.join(", ")})`);
      } else {
        unprobedCommands.push({ name, invokedBy: entry.invokedBy });
      }
      continue;
    }
    if (before?.ok === true && after.ok === false) {
      erroredCommands.push({ name, error: after.error, invokedBy: entry.invokedBy });
      breaking.push(
        `command \`${name}\` started failing (used by ${entry.invokedBy.join(", ")}): ${after.error ?? "no error text"}`,
      );
    }
    if (!before) continue;
    const shape = shapeDiff(before.dataShape, after.dataShape);
    if (shape.typeChanges.length > 0) {
      shapeTypeChanges.push({ name, typeChanges: shape.typeChanges, invokedBy: entry.invokedBy });
      for (const change of shape.typeChanges) {
        breaking.push(
          `command \`${name}\` field \`${change.key}\` type changed ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)} (used by ${entry.invokedBy.join(", ")})`,
        );
      }
    }
    if (shape.addedKeys.length > 0 || shape.removedKeys.length > 0) {
      shapeKeyChanges.push({
        name,
        addedKeys: shape.addedKeys,
        removedKeys: shape.removedKeys,
        invokedBy: entry.invokedBy,
      });
      warnings.push(
        `command \`${name}\` response keys changed (${[
          ...shape.addedKeys.map((key) => `+${key}`),
          ...shape.removedKeys.map((key) => `-${key}`),
        ].join(", ")})`,
      );
    }
  }

  return { missingCommands, erroredCommands, shapeTypeChanges, shapeKeyChanges, unprobedCommands };
}

function classifySeamEvents({ prev, next, seam, breaking, warnings }) {
  const before = new Set(prev.observedEvents ?? []);
  const after = new Set(next.observedEvents ?? []);
  const missingAll = (seam?.events ?? []).filter((event) => before.has(event) && !after.has(event));
  const missingEvents = missingAll.filter((event) => !AMBIENT_EVENTS.has(event));
  const ambientEvents = missingAll.filter((event) => AMBIENT_EVENTS.has(event));
  for (const event of missingEvents) {
    breaking.push(`event \`${event}\` disappeared from the observed frame stream`);
  }
  for (const event of ambientEvents) {
    warnings.push(`ambient extension event \`${event}\` was not observed`);
  }
  return { missingEvents, ambientEvents };
}

function classifySeamFlags({ beforeFlags, afterFlags, seam, breaking }) {
  const removedCliFlags = (seam?.cliFlags ?? []).filter(
    (flag) => beforeFlags.has(normalizeFlag(flag)) && !afterFlags.has(normalizeFlag(flag)),
  );
  for (const flag of removedCliFlags) {
    breaking.push(`CLI flag \`${flag}\` removed (used by the provider)`);
  }
  return removedCliFlags;
}

function classifyHandshake({ before, after, breaking, warnings }) {
  if (
    Array.isArray(before.supportedProtocolVersions) &&
    before.supportedProtocolVersions.includes(2) &&
    !after.supportedProtocolVersions?.includes(2)
  ) {
    breaking.push("handshake stopped advertising protocol v2");
  }
  if (before.protocolVersion !== after.protocolVersion) {
    breaking.push(
      `handshake protocolVersion changed: ${before.protocolVersion} -> ${after.protocolVersion}`,
    );
  }
  if (
    before.supportsBashExcludeFromContext === true &&
    after.supportsBashExcludeFromContext !== true
  ) {
    breaking.push("handshake stopped advertising supportsBashExcludeFromContext");
  }
  if (
    before.maxFrameBytes !== after.maxFrameBytes ||
    before.maxReassembledFrameBytes !== after.maxReassembledFrameBytes
  ) {
    warnings.push("handshake frame limits changed; v2 negotiation may be skipped");
  }
}

/**
 * Compare two surface snapshots. `seam` is optional; when supplied, removals
 * of or type changes in the commands/events/flags Paseo actually uses are
 * classified as breaking. Added/removed top-level response keys stay warnings
 * because OMP state fields are optional.
 */
export function diffSnapshots(prev, next, seam = null) {
  assertSnapshotSchema(prev, next);
  assertSeam(seam);

  const prevCommands = prev.commands ?? {};
  const nextCommands = next.commands ?? {};
  const commands = diffCommands(prevCommands, nextCommands);
  const events = diffEvents(prev, next);
  const flags = diffFlags(prev, next);
  const handshake = diffHandshake(prev.handshake, next.handshake);
  const models = countState(prev.models?.count, next.models?.count);
  const availableCommands = countState(
    prev.availableCommands?.count,
    next.availableCommands?.count,
  );
  const breaking = [];
  const warnings = collectWarnings(commands, events);
  const decoderProblems = diffDecoderProblems(prev, next, breaking, warnings);

  const seamCommandResult = classifySeamCommands({
    prevCommands,
    nextCommands,
    seam,
    breaking,
    warnings,
  });
  const seamEvents = classifySeamEvents({ prev, next, seam, breaking, warnings });
  const seamRemovedFlags = classifySeamFlags({
    beforeFlags: flags.set.before,
    afterFlags: flags.set.after,
    seam,
    breaking,
  });
  classifyHandshake({ before: handshake.before, after: handshake.after, breaking, warnings });

  return {
    schemaVersion: 2,
    omp: {
      before: prev.omp?.version ?? null,
      after: next.omp?.version ?? null,
      changed: (prev.omp?.version ?? null) !== (next.omp?.version ?? null),
    },
    commands,
    events,
    cliFlags: { added: flags.added, removed: flags.removed },
    handshake,
    models,
    availableCommands,
    decoderProblems,
    seam: {
      ...seamCommandResult,
      sourceSha256: seam?.sourceSha256 ?? null,
      missingEvents: seamEvents.missingEvents,
      ambientEvents: seamEvents.ambientEvents,
      removedCliFlags: seamRemovedFlags,
      commandCount: seamCommandEntries(seam).length,
      probedCommandCount: Object.keys(seam?.commands ?? {}).filter(
        (name) =>
          Object.prototype.hasOwnProperty.call(prevCommands, name) ||
          Object.prototype.hasOwnProperty.call(nextCommands, name),
      ).length,
    },
    breaking,
    warnings,
  };
}

function list(values) {
  return values.length ? values.join(", ") : "—";
}

function headerLines(diff) {
  const lines = [
    `# OMP surface diff — ${diff.omp.before ?? "unknown"} → ${diff.omp.after ?? "unknown"}`,
    "",
    `- Commands: +${diff.commands.added.length} / -${diff.commands.removed.length} / ~${diff.commands.changed.length}`,
    `- Observed events: +${diff.events.added.length} / -${diff.events.removed.length}`,
    `- CLI flags: +${diff.cliFlags.added.length} / -${diff.cliFlags.removed.length}`,
    `- Breaking seam changes: ${diff.breaking.length}`,
    `- Probed seam commands: ${diff.seam.probedCommandCount}/${diff.seam.commandCount}`,
  ];
  if (diff.seam.unprobedCommands.length > 0) {
    lines.push(
      `- Not probed (mutating/model commands): ${diff.seam.unprobedCommands.map((entry) => `\`${entry.name}\``).join(", ")}`,
    );
  }
  lines.push("");
  return lines;
}

function breakingSection(diff) {
  const lines = ["## Breaking"];
  if (diff.breaking.length === 0) {
    lines.push("None.");
  } else {
    for (const item of diff.breaking) lines.push(`- ${item}`);
  }
  lines.push("");
  return lines;
}

function warningsSection(diff) {
  if (diff.warnings.length === 0) return [];
  return ["## Warnings", ...diff.warnings.map((item) => `- ${item}`), ""];
}

function commandsSection(diff) {
  const { added, removed, changed } = diff.commands;
  if (added.length === 0 && removed.length === 0 && changed.length === 0) return [];
  const lines = ["## Commands", "| Change | Command | Detail |", "| --- | --- | --- |"];
  for (const name of added) lines.push(`| added | \`${name}\` |  |`);
  for (const name of removed) lines.push(`| removed | \`${name}\` |  |`);
  for (const change of changed) {
    const detail = [
      change.fromOk !== change.toOk ? `ok ${change.fromOk} -> ${change.toOk}` : "",
      ...change.typeChanges.map(
        (typeChange) =>
          `type ${typeChange.key}: ${JSON.stringify(typeChange.before)} -> ${JSON.stringify(typeChange.after)}`,
      ),
      change.addedKeys.length ? `added keys: ${change.addedKeys.join(", ")}` : "",
      change.removedKeys.length ? `removed keys: ${change.removedKeys.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("; ");
    lines.push(`| changed | \`${change.name}\` | ${detail} |`);
  }
  lines.push("");
  return lines;
}

function eventsSection(diff) {
  if (diff.events.added.length === 0 && diff.events.removed.length === 0) return [];
  return [
    "## Events",
    `- added: ${list(diff.events.added)}`,
    `- removed: ${list(diff.events.removed)}`,
    "",
  ];
}

function flagsSection(diff) {
  if (diff.cliFlags.added.length === 0 && diff.cliFlags.removed.length === 0) return [];
  return [
    "## CLI flags",
    `- added: ${list(diff.cliFlags.added)}`,
    `- removed: ${list(diff.cliFlags.removed)}`,
    "",
  ];
}

function handshakeSection(diff) {
  const keys = Object.keys(diff.handshake.changed);
  if (keys.length === 0) return [];
  const lines = ["## Handshake"];
  for (const key of keys) {
    const change = diff.handshake.changed[key];
    lines.push(
      `- \`${key}\`: \`${JSON.stringify(change.before)}\` -> \`${JSON.stringify(change.after)}\``,
    );
  }
  lines.push("");
  return lines;
}

function countsSection(diff) {
  return [
    "## Counts",
    `- Models: ${diff.models.before ?? "?"} -> ${diff.models.after ?? "?"}${diff.models.changed ? " (changed)" : ""}`,
    `- Available commands: ${diff.availableCommands.before ?? "?"} -> ${diff.availableCommands.after ?? "?"}${diff.availableCommands.changed ? " (changed)" : ""}`,
    "",
  ];
}

export function reportMarkdown(diff) {
  return [
    ...headerLines(diff),
    ...breakingSection(diff),
    ...warningsSection(diff),
    ...commandsSection(diff),
    ...eventsSection(diff),
    ...flagsSection(diff),
    ...handshakeSection(diff),
    ...countsSection(diff),
  ].join("\n");
}

function parseCli(argv) {
  const opts = {
    prev: undefined,
    next: undefined,
    seams: join(HERE, "provider-seams.json"),
    out: undefined,
    json: false,
    failOnBreaking: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--seams") opts.seams = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg === "--fail-on-breaking") opts.failOnBreaking = true;
    else if (arg === "--no-seams") opts.seams = null;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: diff.mjs PREV.json NEXT.json [--seams provider-seams.json] [--out FILE]\n" +
          "                 [--json] [--fail-on-breaking] [--no-seams]",
      );
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) throw new Error("Expected two snapshot files");
  [opts.prev, opts.next] = positional;
  return opts;
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  const prev = JSON.parse(readFileSync(opts.prev, "utf8"));
  const next = JSON.parse(readFileSync(opts.next, "utf8"));
  let seam = null;
  if (opts.seams) {
    try {
      seam = JSON.parse(readFileSync(opts.seams, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      console.error(
        `warning: seam file not found, diffing without seam classification: ${opts.seams}`,
      );
    }
  }
  const diff = diffSnapshots(prev, next, seam);
  const output = opts.json ? `${JSON.stringify(diff, null, 2)}\n` : `${reportMarkdown(diff)}\n`;
  if (opts.out) writeFileSync(opts.out, output);
  process.stdout.write(output);
  if (opts.failOnBreaking && diff.breaking.length > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  }
}
