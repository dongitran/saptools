import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "006-debugger-statement.mjs");
const LINE = readFileSync(FIXTURE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-debugger-statement")) + 1;

test("log does not stop the app at its own debugger statements", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "debugger-statement ready" });
  try {
    // 30 ticks take 1.5 s; an app stopped at its first `debugger;` emits one.
    const result = await runCli([
      "log",
      "--port", fixture.port.toString(),
      "--at", `fixtures/006-debugger-statement.mjs:${LINE.toString()}`,
      "--expr", "n",
      "--max-events", "30",
      "--duration", "10",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const trailer = JSON.parse(result.stderr.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
    expect(trailer).toEqual({ stopped: "max-events", emitted: 30 });
  } finally {
    await fixture.close();
  }
});
