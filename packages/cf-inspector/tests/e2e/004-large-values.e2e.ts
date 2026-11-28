import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import type { SnapshotResult } from "../../src/types.js";

import { ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "005-large-values.mjs");
const LINE = readFileSync(FIXTURE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-large-values")) + 1;
const AT = `fixtures/005-large-values.mjs:${LINE.toString()}`;

function captureOf(result: SnapshotResult, expression: string): SnapshotResult["captures"][number] {
  const capture = result.captures.find((candidate) => candidate.expression === expression);
  if (capture === undefined) {
    throw new Error(`No capture for ${expression}`);
  }
  return capture;
}

test("snapshot captures huge, sparse, and numerically keyed values without reading them in full", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "large-values ready" });
  try {
    const started = Date.now();
    const result = await runCli([
      "snapshot",
      "--port", fixture.port.toString(),
      "--bp", AT,
      "--capture", "rows, sparse, byId, small, holder, batch, mid",
      "--timeout", "20",
      "--quiet",
    ], 60_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.stdout.length).toBeLessThan(100_000);
    const snapshot = JSON.parse(result.stdout) as SnapshotResult;
    expect(snapshot.pausedDurationMs ?? Number.POSITIVE_INFINITY).toBeLessThan(5_000);

    const rows = JSON.parse(captureOf(snapshot, "rows").value ?? "null") as unknown;
    expect(Array.isArray(rows)).toBe(true);
    expect((rows as readonly unknown[]).slice(0, 2)).toEqual([{ index: 0 }, { index: 1 }]);
    // 20 of the 1,000,000 elements are shown; `length` is not an element.
    expect(captureOf(snapshot, "rows").omittedCount).toBe(999_980);
    expect(JSON.parse(captureOf(snapshot, "mid").value ?? "null")).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(captureOf(snapshot, "mid").omittedCount).toBe(980);
    expect(JSON.parse(captureOf(snapshot, "batch").value ?? "null")).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(captureOf(snapshot, "batch").omittedCount).toBe(1_980);

    expect(captureOf(snapshot, "sparse").value?.length ?? 0).toBeLessThan(1_000);
    expect(JSON.parse(captureOf(snapshot, "byId").value ?? "null")).toEqual({
      50000000: "order",
      50000001: "invoice",
    });
    expect(JSON.parse(captureOf(snapshot, "small").value ?? "null")).toEqual([1, 2, 3]);
    const holder = JSON.parse(captureOf(snapshot, "holder").value ?? "null") as Record<string, unknown>;
    expect(Object.keys(holder)).toEqual(["rows", "sparse", "byId", "small", "batch", "mid"]);
  } finally {
    await fixture.close();
  }
});

test("snapshot receives a capture larger than 100 MiB instead of losing the connection", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "large-values ready" });
  try {
    const result = await runCli([
      "snapshot",
      "--port", fixture.port.toString(),
      "--bp", AT,
      "--capture", "huge, small",
      "--max-value-length", "64",
      "--timeout", "20",
      "--quiet",
    ], 60_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(result.stderr).not.toContain("Debugger.resume failed");
    const snapshot = JSON.parse(result.stdout) as SnapshotResult;
    expect(snapshot.pausedDurationMs).not.toBeNull();
    const huge = captureOf(snapshot, "huge");
    expect(huge).toMatchObject({ type: "string", truncated: true, originalLength: 110 * 1024 * 1024 + 2 });
    expect(huge.value).toHaveLength(64);
    expect(JSON.parse(captureOf(snapshot, "small").value ?? "null")).toEqual([1, 2, 3]);
  } finally {
    await fixture.close();
  }
});
