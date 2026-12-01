import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestBaseline } from "../check.mjs";

test("latestBaseline picks the numerically newest snapshot, not lexical order", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-surface-baselines-"));
  try {
    writeFileSync(join(dir, "surface-19.9.0.json"), "{}\n");
    writeFileSync(join(dir, "surface-19.10.0.json"), "{}\n");
    writeFileSync(join(dir, "notes.json"), "{}\n");
    assert.equal(latestBaseline(dir), join(dir, "surface-19.10.0.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("latestBaseline returns null for an empty directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-surface-empty-"));
  try {
    assert.equal(latestBaseline(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
