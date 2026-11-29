import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { CLI_PATH, ensureCliBuilt, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// A worker that runs the marked line every 2 ms, so log writes steadily.
const FIXTURE = resolve(HERE, "fixtures", "009-terminated-worker.mjs");
const WORKER_FILE = resolve(HERE, "fixtures", "009-terminated-worker-worker.mjs");
const WORKER_AT = `fixtures/009-terminated-worker-worker.mjs:${(readFileSync(WORKER_FILE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-terminated-worker")) + 1).toString()}`;

test("log stops at once on a signal although its reader stopped reading", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({
    fixturePath: FIXTURE,
    readyText: "terminated-worker ready",
    env: { TERMINATE_AFTER_MS: "600000" },
  });
  const cli = spawn(process.execPath, [
    CLI_PATH, "log", "--port", fixture.port.toString(), "--at", WORKER_AT, "--expr", "k", "--duration", "60",
  ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off" } });
  let stderr = "";
  cli.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<number | null>((resolveExit) => {
    cli.once("exit", (code) => {
      resolveExit(code);
    });
  });
  try {
    // Read the first events, then stop reading, as `| sleep 600` does.
    await new Promise<void>((resolveData) => {
      cli.stdout.once("data", () => {
        cli.stdout.pause();
        resolveData();
      });
    });
    // Let unread events pile up past the pipe's buffer.
    await new Promise<void>((resolveWait) => {
      setTimeout(resolveWait, 1_500);
    });
    const signalledAt = Date.now();
    cli.kill("SIGINT");
    expect(await exited, stderr).toBe(0);
    expect(Date.now() - signalledAt).toBeLessThan(5_000);
    expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ stopped: "signal" });
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) {
      cli.kill("SIGKILL");
    }
    await fixture.close();
  }
});
