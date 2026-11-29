import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import type { SpawnedFixture } from "./helpers.js";
import { ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "011-inspect-brk.mjs");
const HOST_FIXTURE = resolve(HERE, "fixtures", "011-inspect-brk-host.mjs");
const WORKER_FIXTURE = resolve(HERE, "fixtures", "011-inspect-brk-worker.mjs");
const POOL_FIXTURE = resolve(HERE, "fixtures", "011-inspect-brk-pool.mjs");

function markedLine(file: string, marker: string): string {
  const line = readFileSync(file, "utf8").split("\n").findIndex((text) => text.includes(marker)) + 1;
  return `fixtures/${basename(file)}:${line.toString()}`;
}

const STARTUP_AT = markedLine(FIXTURE, "cf-inspector-inspect-brk");
const WORKER_AT = markedLine(WORKER_FIXTURE, "cf-inspector-inspect-brk-worker");
const POOL_AT = markedLine(POOL_FIXTURE, "cf-inspector-inspect-brk-pool");

/** The highest "started N" count the pool fixture wrote. */
function startedWorkers(output: string): number {
  return Math.max(0, ...[...output.matchAll(/started (\d+)/gu)].map((match) => Number(match[1])));
}

interface WaitingTarget {
  readonly fixture: SpawnedFixture;
  readonly stdout: () => string;
}

async function withWaitingTarget<T>(
  run: (target: WaitingTarget) => Promise<T>,
  fixturePath: string = FIXTURE,
  env: Readonly<Record<string, string>> = {},
): Promise<T> {
  const fixture = await spawnFixture({ fixturePath, inspectFlag: "--inspect-brk", env });
  let stdout = "";
  fixture.child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  try {
    return await run({ fixture, stdout: () => stdout });
  } finally {
    await fixture.close();
  }
}

test.describe("a target started with --inspect-brk", () => {
  test("snapshot arms, starts the target, and catches its first call", async () => {
    ensureCliBuilt();
    const result = await withWaitingTarget(async ({ fixture }) => await runCli([
      "snapshot", "--port", fixture.port.toString(), "--bp", STARTUP_AT, "--capture", "value", "--timeout", "15",
    ], 30_000));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain("was waiting for a debugger");
    expect(result.stderr).not.toContain("did not bind");
    const snapshot = JSON.parse(result.stdout) as { readonly captures: readonly { readonly value?: unknown }[] };
    expect(snapshot.captures[0]?.value).toBe("7");
  });

  test("log arms, starts the target, and streams from its first call", async () => {
    ensureCliBuilt();
    const result = await withWaitingTarget(async ({ fixture }) => await runCli([
      "log", "--port", fixture.port.toString(), "--at", STARTUP_AT, "--expr", "value",
      "--max-events", "1", "--duration", "15",
    ], 30_000));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain("was waiting for a debugger");
    const event = JSON.parse(result.stdout.trim()) as { readonly value?: unknown };
    expect(event.value).toBe("7");
  });

  test("snapshot runs its setup evaluations before it lets the target run", async () => {
    ensureCliBuilt();
    const result = await withWaitingTarget(async ({ fixture }) => await runCli([
      "snapshot", "--port", fixture.port.toString(), "--setup-eval", "globalThis.cfiSetup = 5",
      "--bp", STARTUP_AT, "--capture", "value + globalThis.cfiSetup", "--timeout", "15",
    ], 30_000));
    expect(result.exitCode, result.stderr).toBe(0);
    const snapshot = JSON.parse(result.stdout) as { readonly captures: readonly { readonly value?: unknown }[] };
    expect(snapshot.captures[0]?.value).toBe("12");
  });

  test("eval answers without letting the target run", async () => {
    ensureCliBuilt();
    await withWaitingTarget(async ({ fixture, stdout }) => {
      const plain = await runCli(["eval", "--port", fixture.port.toString(), "--expr", "6 * 7", "--no-json"], 30_000);
      expect(plain.exitCode, plain.stderr).toBe(0);
      expect(plain.stdout.trim()).toBe("42");
      expect(plain.stderr).toContain("waiting for a debugger");
      // A promise cannot settle before the target runs; its rejection must not end the target later.
      const rejected = await runCli([
        "eval", "--port", fixture.port.toString(), "--expr", "Promise.reject(new Error(\"later\"))", "--no-json",
      ], 30_000);
      expect(rejected.exitCode, rejected.stderr).toBe(0);
      expect(rejected.stdout.trim()).toBe("Promise");
      const started = await runCli([
        "log", "--port", fixture.port.toString(), "--at", STARTUP_AT, "--expr", "value", "--max-events", "1", "--duration", "15",
      ], 30_000);
      expect(started.exitCode, started.stderr).toBe(0);
      expect(stdout()).toContain("inspect-brk started");
      // Still answering once it has run, so the rejection did not end it.
      const alive = await runCli(["eval", "--port", fixture.port.toString(), "--expr", "typeof setTimeout", "--no-json"], 30_000);
      expect(alive.exitCode, alive.stderr).toBe(0);
      expect(alive.stdout.trim()).toBe("function");
    });
  });

  test("watch lets the workers of such a process run as well", async () => {
    ensureCliBuilt();
    const result = await withWaitingTarget(async ({ fixture }) => await runCli([
      "watch", "--port", fixture.port.toString(), "--bp", WORKER_AT, "--capture", "beats",
      "--max-events", "2", "--duration", "15",
    ], 30_000), HOST_FIXTURE);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr.match(/was waiting for a debugger/g)).toHaveLength(1);
    const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as { readonly isolate?: unknown });
    expect(events).toHaveLength(2);
    expect(events[0]?.isolate).toMatchObject({ kind: "worker" });
  });

  test("a later command lets run the workers started while no command was attached", async () => {
    ensureCliBuilt();
    await withWaitingTarget(async ({ fixture, stdout }) => {
      const port = fixture.port.toString();
      const first = await runCli([
        "log", "--port", port, "--at", WORKER_AT, "--expr", "beats", "--max-events", "1", "--duration", "15",
      ], 30_000);
      expect(first.exitCode, first.stderr).toBe(0);
      expect(first.stderr).toContain("wait for a debugger as well");
      // Workers started now wait for a debugger, with none attached.
      await expect.poll(() => stdout(), { timeout: 10_000 }).toContain("worker 3 started");
      expect(stdout()).not.toContain("worker 2 says running");
      const second = await runCli([
        "watch", "--port", port, "--bp", WORKER_AT, "--capture", "beats", "--max-events", "2", "--duration", "15",
      ], 30_000);
      expect(second.exitCode, second.stderr).toBe(0);
      await expect.poll(() => stdout(), { timeout: 10_000 }).toContain("worker 2 says running");
      expect(stdout()).toContain("worker 3 says running");
    }, HOST_FIXTURE, { SPAWN_EVERY_MS: "400" });
  });

  test("workers that start after the churn guard stepped in are still let run", async () => {
    ensureCliBuilt();
    await withWaitingTarget(async ({ fixture, stdout }) => {
      const result = await runCli([
        "log", "--port", fixture.port.toString(), "--at", POOL_AT, "--expr", "1", "--duration", "6",
      ], 30_000);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toContain("workers ended right after being set up");
      // Each of the 4 workers lives at most 30 ms. A worker left waiting for
      // a debugger would never end, and the pool would stop starting new ones.
      expect(startedWorkers(stdout())).toBeGreaterThan(150);
    }, POOL_FIXTURE);
  });

  test("list-scripts leaves the target waiting and says why so few scripts are loaded", async () => {
    ensureCliBuilt();
    await withWaitingTarget(async ({ fixture, stdout }) => {
      const result = await runCli(["list-scripts", "--port", fixture.port.toString()], 30_000);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toContain("waiting for a debugger");
      const again = await runCli(["list-scripts", "--port", fixture.port.toString()], 30_000);
      expect(again.exitCode, again.stderr).toBe(0);
      expect(stdout()).not.toContain("inspect-brk started");
    });
  });
});
