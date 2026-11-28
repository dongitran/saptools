import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { CLI_PATH, ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "007-worker-lifecycle.mjs");
const WORKER_FILE = resolve(HERE, "fixtures", "007-worker-lifecycle-worker.mjs");
const WORKER_AT = `fixtures/007-worker-lifecycle-worker.mjs:${(readFileSync(WORKER_FILE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-worker-lifecycle")) + 1).toString()}`;

interface ClosedOutputRun {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly msAfterClose: number;
}

/**
 * Runs the CLI with its stdout piped, closes the reading end after the first
 * event, as `| head -n 1` does, and reports how the CLI ends.
 */
async function runWithOutputClosedAfterFirstEvent(args: readonly string[]): Promise<ClosedOutputRun> {
  const cli = spawn(process.execPath, [CLI_PATH, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off" },
  });
  let stderr = "";
  cli.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<number | null>((resolveExit) => {
    cli.once("exit", (code) => {
      resolveExit(code);
    });
  });
  await new Promise<void>((resolveEvent) => {
    cli.stdout.once("data", () => {
      resolveEvent();
    });
  });
  const closedAt = performance.now();
  cli.stdout.destroy();
  const exitCode = await exited;
  return { exitCode, stderr, msAfterClose: performance.now() - closedAt };
}

function trailerOf(stderr: string): unknown {
  return JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}");
}

test("watch stops and resumes its worker when the reader of its output goes away", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "worker-lifecycle ready" });
  try {
    const port = fixture.port.toString();
    const run = await runWithOutputClosedAfterFirstEvent([
      "watch", "--port", port, "--bp", WORKER_AT, "--capture", "k", "--duration", "30",
    ]);
    expect(run.stderr).not.toContain("EPIPE");
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.msAfterClose).toBeLessThan(10_000);
    expect(trailerOf(run.stderr)).toMatchObject({ stopped: "output-closed" });

    // The worker still runs that line: a logpoint on it reports a hit.
    const after = await runCli([
      "log", "--port", port, "--at", WORKER_AT, "--expr", "n", "--max-events", "1", "--duration", "10",
    ], 30_000);
    expect(after.exitCode, after.stderr).toBe(0);
    expect(trailerOf(after.stderr)).toMatchObject({ stopped: "max-events", emitted: 1 });
  } finally {
    await fixture.close();
  }
});

test("log stops with a trailer when the reader of its output goes away", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "worker-lifecycle ready" });
  try {
    const run = await runWithOutputClosedAfterFirstEvent([
      "log", "--port", fixture.port.toString(), "--at", WORKER_AT, "--expr", "n", "--duration", "30",
    ]);
    expect(run.stderr).not.toContain("EPIPE");
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.msAfterClose).toBeLessThan(10_000);
    expect(trailerOf(run.stderr)).toMatchObject({ stopped: "output-closed" });
  } finally {
    await fixture.close();
  }
});
