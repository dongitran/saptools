import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "009-terminated-worker.mjs");
const WORKER_FILE = resolve(HERE, "fixtures", "009-terminated-worker-worker.mjs");
const WORKER_AT = `fixtures/009-terminated-worker-worker.mjs:${(readFileSync(WORKER_FILE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-terminated-worker")) + 1).toString()}`;

// Keeps the worker paused for 4 s, so that worker 1, terminated 2.5 s after
// the fixture starts, is terminated while its hit is being captured.
const SLOW_CAPTURE = "(() => { const end = Date.now() + 4000; while (Date.now() < end) {} return k; })()";

async function withTerminatedWorker<T>(
  run: (port: string) => Promise<T>,
  env: Readonly<Record<string, string>> = {},
): Promise<T> {
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "terminated-worker ready", env });
  try {
    return await run(fixture.port.toString());
  } finally {
    await fixture.close();
  }
}

test.describe("a worker terminated while its hit is captured", () => {
  test("snapshot skips the lost hit and takes the next one", async () => {
    ensureCliBuilt();
    const result = await withTerminatedWorker(async (port) => await runCli([
      "snapshot", "--port", port, "--bp", WORKER_AT, "--capture", SLOW_CAPTURE, "--timeout", "20", "--quiet",
    ], 40_000));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain("worker 1 ended while its hit was being captured");
    const snapshot = JSON.parse(result.stdout) as {
      readonly isolate: unknown;
      readonly captures: readonly Record<string, unknown>[];
    };
    expect(snapshot.isolate).toEqual({ kind: "worker", workerId: "2" });
    expect(snapshot.captures[0]).not.toHaveProperty("error");
  });

  test("snapshot says how many hits it skipped when every worker is terminated", async () => {
    ensureCliBuilt();
    const result = await withTerminatedWorker(async (port) => await runCli([
      "snapshot", "--port", port, "--bp", WORKER_AT, "--capture", SLOW_CAPTURE, "--timeout", "6", "--quiet",
    ], 40_000), { TERMINATE_EVERY_WORKER: "1" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("BREAKPOINT_NOT_HIT");
    expect(result.stderr).toMatch(/\d+ hits? (?:was|were) skipped, as/u);
    expect(result.stderr).not.toContain("no hit was observed");
  });

  test("snapshot pinned to that worker fails instead of returning lost values", async () => {
    ensureCliBuilt();
    const result = await withTerminatedWorker(async (port) => await runCli([
      "snapshot", "--port", port, "--worker-id", "1", "--bp", WORKER_AT, "--capture", SLOW_CAPTURE,
      "--timeout", "20", "--quiet",
    ], 40_000));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("The worker was terminated while its hit was being captured");
    expect(result.stdout).toBe("");
  });
});
