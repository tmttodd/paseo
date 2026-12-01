#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { probeOmp } from "./probe.mjs";
import { readProviderFiles, scanProviderTexts } from "./provider-seams.mjs";
import { diffSnapshots, reportMarkdown } from "./diff.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SURFACE_DIR = join(HERE, "surface");

function versionParts(name) {
  const match = name.match(/^surface-(.+)\.json$/);
  if (!match) return null;
  return match[1].split(".").map((part) => {
    const number = Number(part);
    return Number.isFinite(number) ? number : 0;
  });
}

export function latestBaseline(dir = SURFACE_DIR) {
  const candidates = readdirSync(dir)
    .filter((name) => versionParts(name) !== null)
    .sort((a, b) => {
      const left = versionParts(a);
      const right = versionParts(b);
      for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) return diff;
      }
      return a.localeCompare(b);
    });
  return candidates.length ? join(dir, candidates[candidates.length - 1]) : null;
}

function parseCli(argv) {
  const opts = {
    command: process.env.OMP_COMMAND || "omp",
    profile: undefined,
    root: process.cwd(),
    baseline: undefined,
    out: undefined,
    json: false,
    failOnBreaking: true,
    timeoutMs: 30_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--omp") opts.command = argv[++i];
    else if (arg === "--profile") opts.profile = argv[++i];
    else if (arg === "--root") opts.root = argv[++i];
    else if (arg === "--baseline") opts.baseline = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg === "--no-fail") opts.failOnBreaking = false;
    else if (arg === "--timeout") opts.timeoutMs = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: check.mjs [--baseline FILE] [--omp PATH] [--profile NAME]",
          "                  [--root REPO] [--out FILE] [--json] [--no-fail] [--timeout MS]",
          "",
          "Probes the candidate OMP binary, derives the provider seam from current",
          "source, diffs against the committed baseline, and exits 1 on a breaking",
          "seam change. With no --baseline it uses the newest surface-*.json.",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export async function checkOmp(opts) {
  const baselinePath = opts.baseline ?? latestBaseline();
  if (!baselinePath) throw new Error("No baseline snapshot found; pass --baseline");
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const candidate = await probeOmp({
    command: opts.command,
    profile: opts.profile,
    timeoutMs: opts.timeoutMs,
  });
  const seam = scanProviderTexts(readProviderFiles(opts.root));
  if (seam.invokedCommandCount === 0) {
    throw new Error("Provider seam has no invoked commands; refusing a vacuous check");
  }
  const diff = diffSnapshots(baseline, candidate, seam);
  return { baselinePath, baseline, candidate, seam, diff };
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const result = await checkOmp(opts);
  if (opts.out) writeFileSync(opts.out, `${JSON.stringify(result.candidate, null, 2)}\n`);
  const report = reportMarkdown(result.diff);
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          baseline: result.baselinePath,
          candidate: opts.out ?? null,
          omp: result.diff.omp,
          breaking: result.diff.breaking,
          warnings: result.diff.warnings,
          decoderProblems: result.diff.decoderProblems,
          seam: {
            sourceSha256: result.seam.sourceSha256,
            invokedCommandCount: result.seam.invokedCommandCount,
            probedCommandCount: result.diff.seam.probedCommandCount,
            unprobedCommands: result.diff.seam.unprobedCommands.map((entry) => entry.name),
          },
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(`${report}\n`);
  }
  if (opts.failOnBreaking && result.diff.breaking.length > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
