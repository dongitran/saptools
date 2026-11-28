import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { CLI_PATH, ensureCliBuilt, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "004-frame-scope.mjs");
const LINE = readFileSync(FIXTURE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-frame-scope")) + 1;

test("an attached log lets the target exit instead of holding it until the command ends", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "frame-scope ready", pipeStdin: true });
  const cli = spawn(process.execPath, [
    CLI_PATH,
    "log",
    "--port", fixture.port.toString(),
    "--at", `fixtures/004-frame-scope.mjs:${LINE.toString()}`,
    "--expr", "k",
    "--duration", "60",
    "--ready-event",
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
  cli.stdout.resume();
  const cliExited = new Promise<number | null>((resolveExit) => {
    cli.once("exit", (code) => {
      resolveExit(code);
    });
  });
  const fixtureExited = new Promise<void>((resolveExit) => {
    fixture.child.once("exit", () => {
      resolveExit();
    });
  });
  try {
    await armed;
    const exitRequestedAt = Date.now();
    fixture.child.stdin?.write("exit-now\n");
    await fixtureExited;
    // Node waits for attached clients before the process ends.
    expect(Date.now() - exitRequestedAt).toBeLessThan(5_000);
    expect(await cliExited).toBe(0);
    expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ stopped: "transport-closed" });
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) {
      cli.kill("SIGKILL");
    }
    await fixture.close();
  }
});
