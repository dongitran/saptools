import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import type { LogpointEvent } from "../../src/logpoint/events.js";
import type { SnapshotResult } from "../../src/types.js";

import { ensureCliBuilt, runCli, spawnFixture, type SpawnedFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FRAME_FIXTURE = resolve(HERE, "fixtures", "004-frame-scope.mjs");
const FRAME_LINE = markerLine("cf-inspector-frame-scope");
const FRAME_AT = `fixtures/004-frame-scope.mjs:${FRAME_LINE.toString()}`;

function markerLine(marker: string): number {
  const index = readFileSync(FRAME_FIXTURE, "utf8")
    .split("\n")
    .findIndex((line) => line.includes(marker));
  if (index < 0) {
    throw new Error(`Missing frame-scope fixture marker: ${marker}`);
  }
  return index + 1;
}

async function spawnFrameFixture(): Promise<SpawnedFixture> {
  return await spawnFixture({
    fixturePath: FRAME_FIXTURE,
    readyText: "frame-scope ready",
    pipeStdin: true,
  });
}

function logEvents(stdout: string): readonly LogpointEvent[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LogpointEvent);
}

function captureValue(result: SnapshotResult, expression: string): string | undefined {
  return result.captures.find((capture) => capture.expression === expression)?.value;
}

async function readInspecteeGlobalKeys(port: number, globalName: string): Promise<readonly string[]> {
  const result = await runCli([
    "eval",
    "--port", port.toString(),
    "--expr", `JSON.stringify(Object.keys(globalThis.${globalName} ?? {}))`,
    "--no-json",
  ], 30_000);
  expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim()) as readonly string[];
}

/**
 * Collects the inspectee's stdout and resolves once a line sent through stdin
 * comes back, which proves every earlier stdout write has been delivered.
 */
function collectStdout(fixture: SpawnedFixture): { flush(): Promise<string> } {
  const stdout = fixture.child.stdout;
  const stdin = fixture.child.stdin;
  if (stdout === null || stdin === null) {
    throw new Error("Frame-scope fixture stdio is unavailable");
  }
  let output = "";
  stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  return {
    flush: async (): Promise<string> => {
      const marker = `flush-${Date.now().toString()}`;
      stdin.write(`${marker}\n`);
      await expect.poll(() => output.includes(marker), { timeout: 10_000 }).toBe(true);
      return output;
    },
  };
}

test("log evaluates --expr against the paused frame's receiver, arguments, and short local names", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "log",
      "--port", fixture.port.toString(),
      "--at", FRAME_AT,
      "--expr", "JSON.stringify({ self: this.name, first: arguments[0] === k, r: r.statusCode, s, v, m })",
      "--max-events", "1",
      "--duration", "20",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const events = logEvents(result.stdout);
    expect(events).toHaveLength(1);
    expect(events[0]?.error).toBeUndefined();
    expect(events[0]?.value).toBe(JSON.stringify({
      self: "responder-instance",
      first: true,
      r: 200,
      s: "local-s",
      v: "local-v",
      m: 7,
    }));
  } finally {
    await fixture.close();
  }
});

test("log keeps logpoint values out of the inspectee's own stdout", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const inspecteeStdout = collectStdout(fixture);
    const result = await runCli([
      "log",
      "--port", fixture.port.toString(),
      "--at", FRAME_AT,
      "--expr", "\"frame-scope-probe\"",
      "--max-events", "2",
      "--duration", "20",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(logEvents(result.stdout).map((event) => event.value)).toEqual([
      "frame-scope-probe",
      "frame-scope-probe",
    ]);
    const output = await inspecteeStdout.flush();
    expect(output).not.toContain("frame-scope-probe");
    expect(output).not.toContain("__CFI_LOG_");
  } finally {
    await fixture.close();
  }
});

test("log accepts trailing line comments in --expr and --condition", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "log",
      "--port", fixture.port.toString(),
      "--at", FRAME_AT,
      "--expr", "m // the local m",
      "--condition", "k > 0 // any tick",
      "--max-events", "1",
      "--duration", "20",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const events = logEvents(result.stdout);
    expect(events).toHaveLength(1);
    expect(events[0]?.value).toBe("7");
  } finally {
    await fixture.close();
  }
});

test("snapshot --hit-count keeps the frame's receiver, arguments, and locals visible to --condition", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "snapshot",
      "--port", fixture.port.toString(),
      "--bp", FRAME_AT,
      "--hit-count", "2",
      "--condition",
      "this.name === \"responder-instance\" && arguments.length === 2 && m === 7 && s === \"local-s\" && k > 0",
      "--capture", "k, m",
      "--timeout", "15",
      "--quiet",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const snapshot = JSON.parse(result.stdout) as SnapshotResult;
    expect(captureValue(snapshot, "m")).toBe("7");
    expect(Number(captureValue(snapshot, "k"))).toBeGreaterThan(0);
  } finally {
    await fixture.close();
  }
});

test("snapshot --hit-count counts from zero on every run and leaves no counter behind", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    for (const run of [1, 2]) {
      const result = await runCli([
        "snapshot",
        "--port", fixture.port.toString(),
        "--bp", FRAME_AT,
        "--hit-count", "3",
        "--setup-eval", "globalThis.__frameScopeArmedAt = globalThis.__frameScopeTick",
        "--capture", "k - globalThis.__frameScopeArmedAt",
        "--timeout", "15",
        "--quiet",
      ], 30_000);
      expect(result.exitCode, `run ${run.toString()} stderr: ${result.stderr}`).toBe(0);
      const snapshot = JSON.parse(result.stdout) as SnapshotResult;
      const hitsSinceArming = Number(captureValue(snapshot, "k - globalThis.__frameScopeArmedAt"));
      expect(hitsSinceArming, `run ${run.toString()}`).toBeGreaterThanOrEqual(3);
    }
    expect(await readInspecteeGlobalKeys(fixture.port, "__CFI_HITS")).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("log --hit-count leaves no counter behind in the inspectee", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "log",
      "--port", fixture.port.toString(),
      "--at", FRAME_AT,
      "--expr", "k",
      "--hit-count", "2",
      "--max-events", "1",
      "--duration", "20",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(logEvents(result.stdout)).toHaveLength(1);
    expect(await readInspecteeGlobalKeys(fixture.port, "__CFI_LOG_HITS")).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("snapshot and watch remove their breakpoints before the final resume of a busy line", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({
    fixturePath: FRAME_FIXTURE,
    readyText: "frame-scope ready",
    env: { FRAME_SCOPE_BURST: "200" },
  });
  try {
    const snapshot = await runCli([
      "snapshot",
      "--port", fixture.port.toString(),
      "--bp", FRAME_AT,
      "--capture", "m",
      "--timeout", "15",
    ], 30_000);
    expect(snapshot.exitCode, `stderr: ${snapshot.stderr}`).toBe(0);
    expect(captureValue(JSON.parse(snapshot.stdout) as SnapshotResult, "m")).toBe("7");
    expect(snapshot.stderr).toContain("Breakpoint cleanup: cleared 1 of 1; resumed 0 paused losing isolates.");

    const watch = await runCli([
      "watch",
      "--port", fixture.port.toString(),
      "--bp", FRAME_AT,
      "--capture", "m",
      "--max-events", "2",
      "--timeout", "15",
    ], 30_000);
    expect(watch.exitCode, `stderr: ${watch.stderr}`).toBe(0);
    expect(watch.stdout.trim().split("\n")).toHaveLength(2);
    expect(watch.stderr).toContain("breakpoint cleanup: cleared 1 of 1; resumed 0 paused isolates.");
  } finally {
    await fixture.close();
  }
});

test("eval does not pause the inspectee on a debugger statement", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "eval",
      "--port", fixture.port.toString(),
      "--expr", "(() => { debugger; return 6 * 7; })()",
      "--no-json",
    ], 15_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(result.stdout.trim()).toBe("42");
  } finally {
    await fixture.close();
  }
});
