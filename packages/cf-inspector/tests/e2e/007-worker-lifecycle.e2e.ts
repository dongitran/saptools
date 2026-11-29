import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { CLI_PATH, ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "007-worker-lifecycle.mjs");
const WORKER_FILE = resolve(HERE, "fixtures", "007-worker-lifecycle-worker.mjs");
const WORKER_AT = `fixtures/007-worker-lifecycle-worker.mjs:${(readFileSync(WORKER_FILE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-worker-lifecycle")) + 1).toString()}`;

async function withShortLivedWorker<T>(run: (port: string) => Promise<T>): Promise<T> {
  const fixture = await spawnFixture({
    fixturePath: FIXTURE,
    readyText: "worker-lifecycle ready",
    env: { WORKER_EXIT_AFTER_MS: "2500" },
  });
  try {
    return await run(fixture.port.toString());
  } finally {
    await fixture.close();
  }
}

test("a worker that ends on its own does not end fan-out commands", async () => {
  ensureCliBuilt();
  const logged = await withShortLivedWorker(async (port) =>
    await runCli(["log", "--port", port, "--at", WORKER_AT, "--expr", "n", "--duration", "6"], 30_000));
  expect(logged.exitCode, logged.stderr).toBe(0);
  expect(JSON.parse(logged.stderr.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ stopped: "duration" });

  // The condition never holds, so snapshot must wait out its timeout, after
  // the worker is gone, rather than fail when the worker ends.
  const waited = await withShortLivedWorker(async (port) => await runCli([
    "snapshot", "--port", port, "--bp", WORKER_AT, "--condition", "n < 0", "--timeout", "6", "--quiet",
  ], 30_000));
  expect(waited.stderr).not.toContain("INSPECTOR_CONNECTION_FAILED");
  expect(waited.stderr).toContain("BREAKPOINT_NOT_HIT");
  expect(waited.stderr).toContain("in any isolate after 6000ms");
});

test("watch ends with a trailer when the target exits while nothing is paused", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "worker-lifecycle ready", pipeStdin: true });
  const cli = spawn(process.execPath, [
    CLI_PATH, "watch", "--port", fixture.port.toString(), "--bp", WORKER_AT,
    "--condition", "false", "--duration", "60", "--ready-event",
  ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off" } });
  let stderr = "";
  const armed = new Promise<void>((resolveArmed) => {
    cli.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.includes("\"event\":\"breakpoint-armed\"")) {
        resolveArmed();
      }
    });
  });
  const cliExited = new Promise<number | null>((resolveExit) => {
    cli.once("exit", (code) => {
      resolveExit(code);
    });
  });
  try {
    await armed;
    fixture.child.stdin?.write("exit-now\n");
    expect(await cliExited, stderr).toBe(0);
    expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}")).toEqual({ stopped: "transport-closed", emitted: 0 });
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) {
      cli.kill("SIGKILL");
    }
    await fixture.close();
  }
});

test("the target can exit while a command is pinned to one worker", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "worker-lifecycle ready", pipeStdin: true });
  const cli = spawn(process.execPath, [
    CLI_PATH, "log", "--port", fixture.port.toString(), "--worker", "0", "--at", WORKER_AT,
    "--expr", "n", "--duration", "60",
  ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off" } });
  let stderr = "";
  cli.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const cliExited = new Promise<number | null>((resolveExit) => {
    cli.once("exit", (code) => {
      resolveExit(code);
    });
  });
  const fixtureExited = new Promise<boolean>((resolveExit) => {
    fixture.child.once("exit", () => {
      resolveExit(true);
    });
  });
  try {
    await new Promise<void>((resolveEvent) => {
      cli.stdout.once("data", () => {
        resolveEvent();
      });
    });
    fixture.child.stdin?.write("exit-now\n");
    // Before, the process waited for the command to end on its own.
    const exited = await Promise.race([
      fixtureExited,
      new Promise<boolean>((resolveTimeout) => {
        setTimeout(() => {
          resolveTimeout(false);
        }, 5_000);
      }),
    ]);
    expect(exited).toBe(true);
    expect(await cliExited, stderr).toBe(0);
    expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ stopped: "transport-closed" });
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) {
      cli.kill("SIGKILL");
    }
    await fixture.close();
  }
});

test("the target can exit while watch keeps a worker paused", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "worker-lifecycle ready", pipeStdin: true });
  // A capture that takes a while keeps the worker paused for most of each tick.
  const slowCapture = "(() => { let total = 0; for (let i = 0; i < 1e6; i += 1) { total += i; } return total; })()";
  const cli = spawn(process.execPath, [
    CLI_PATH,
    "watch",
    "--port", fixture.port.toString(),
    "--bp", WORKER_AT,
    "--capture", slowCapture,
    "--duration", "60",
  ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off" } });
  let stderr = "";
  cli.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const cliExited = new Promise<number | null>((resolveExit) => {
    cli.once("exit", (code) => {
      resolveExit(code);
    });
  });
  const firstEvent = new Promise<void>((resolveEvent) => {
    cli.stdout.once("data", () => {
      resolveEvent();
    });
  });
  const fixtureExited = new Promise<boolean>((resolveExit) => {
    fixture.child.once("exit", () => {
      resolveExit(true);
    });
  });
  try {
    await firstEvent;
    fixture.child.stdin?.write("exit-now\n");
    // A worker left paused keeps the process alive for good.
    const exited = await Promise.race([
      fixtureExited,
      new Promise<boolean>((resolveTimeout) => {
        setTimeout(() => {
          resolveTimeout(false);
        }, 5_000);
      }),
    ]);
    expect(exited).toBe(true);
    // watch ends like log does when its connection goes, with a trailer.
    expect(await cliExited, stderr).toBe(0);
    expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ stopped: "transport-closed" });
    expect(stderr).not.toContain("Debugger.resume failed");
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) {
      cli.kill("SIGKILL");
    }
    await fixture.close();
  }
});
