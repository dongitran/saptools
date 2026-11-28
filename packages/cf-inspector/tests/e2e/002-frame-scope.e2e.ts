import { readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";
import { WebSocket } from "ws";

import type { LogpointEvent } from "../../src/logpoint/events.js";
import type { SnapshotResult } from "../../src/types.js";

import { ensureCliBuilt, runCli, spawnFixture, type SpawnedFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FRAME_FIXTURE = resolve(HERE, "fixtures", "004-frame-scope.mjs");
const FRAME_LINE = markerLine("cf-inspector-frame-scope");
const FRAME_AT = `fixtures/004-frame-scope.mjs:${FRAME_LINE.toString()}`;
const SHADOWED_GLOBAL_AT = `fixtures/004-frame-scope.mjs:${markerLine("cf-inspector-shadowed-global").toString()}`;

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

async function evalInInspectee(port: number, expression: string): Promise<string> {
  const result = await runCli([
    "eval",
    "--port", port.toString(),
    "--expr", expression,
    "--no-json",
  ], 30_000);
  expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

async function readInspecteeGlobalKeys(port: number, globalName: string): Promise<readonly string[]> {
  const keys = await evalInInspectee(port, `JSON.stringify(Object.keys(globalThis.${globalName} ?? {}))`);
  return JSON.parse(keys) as readonly string[];
}

async function firstTargetUrl(port: number): Promise<string> {
  const body = await new Promise<string>((resolveBody, rejectBody) => {
    request({ host: "127.0.0.1", port, path: "/json/list", method: "GET" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        text += chunk;
      });
      res.on("end", () => {
        resolveBody(text);
      });
    }).on("error", rejectBody).end();
  });
  const [target] = JSON.parse(body) as readonly { readonly webSocketDebuggerUrl: string }[];
  if (target === undefined) {
    throw new Error("The fixture exposed no inspector target");
  }
  return target.webSocketDebuggerUrl;
}

/**
 * Runs the CLI while a passive second inspector session counts every pause of
 * the target: V8 reports a pause to each session with the Debugger domain on,
 * and this one never resumes or sets anything.
 */
async function countInspecteePauses(
  port: number,
  args: readonly string[],
): Promise<{ readonly result: Awaited<ReturnType<typeof runCli>>; readonly pauses: number }> {
  const socket = new WebSocket(await firstTargetUrl(port), { perMessageDeflate: false });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", () => {
      resolveOpen();
    });
    socket.once("error", rejectOpen);
  });
  let pauses = 0;
  const enabled = new Promise<void>((resolveEnabled) => {
    socket.on("message", (data: Buffer) => {
      const message = JSON.parse(data.toString("utf8")) as { readonly id?: number; readonly method?: string };
      if (message.id === 1) {
        resolveEnabled();
      }
      if (message.method === "Debugger.paused") {
        pauses += 1;
      }
    });
  });
  socket.send(JSON.stringify({ id: 1, method: "Debugger.enable", params: {} }));
  await enabled;
  try {
    const result = await runCli(args, 30_000);
    return { result, pauses };
  } finally {
    socket.close();
  }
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

test("snapshot captures an object literal, as log accepts one", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "snapshot",
      "--port", fixture.port.toString(),
      "--bp", FRAME_AT,
      "--capture", "{ a: m, b: s }",
      "--timeout", "15",
      "--quiet",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const snapshot = JSON.parse(result.stdout) as SnapshotResult;
    expect(JSON.parse(captureValue(snapshot, "{ a: m, b: s }") ?? "null")).toEqual({ a: 7, b: "local-s" });
  } finally {
    await fixture.close();
  }
});

test("log reports values exactly, with their type, cut to the limit by the inspectee", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const logOnce = async (expression: string, extra: readonly string[] = []): Promise<LogpointEvent> => {
      const result = await runCli([
        "log",
        "--port", fixture.port.toString(),
        "--at", FRAME_AT,
        "--expr", expression,
        ...extra,
        "--max-events", "1",
        "--duration", "20",
      ], 30_000);
      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
      const [event] = logEvents(result.stdout);
      if (event === undefined) {
        throw new Error(`No log event for ${expression}`);
      }
      return event;
    };
    expect(await logOnce("\"9007199254740993\"")).toMatchObject({
      value: "9007199254740993",
      raw: "9007199254740993",
      type: "string",
    });
    const missing = await logOnce("undefined");
    expect(missing).toMatchObject({ value: "undefined", type: "undefined" });
    expect(missing.raw).toBeUndefined();
    expect(await logOnce("s", ["--max-value-length", "3"])).toMatchObject({
      value: "loc",
      type: "string",
      truncated: true,
      originalLength: 7,
    });
  } finally {
    await fixture.close();
  }
});

test("log and snapshot --hit-count keep working in a frame with a local named globalThis", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const port = fixture.port.toString();
    for (const hitCount of [[], ["--hit-count", "2"]]) {
      const logged = await runCli([
        "log",
        "--port", port,
        "--at", SHADOWED_GLOBAL_AT,
        "--expr", "k",
        ...hitCount,
        "--max-events", "2",
        "--duration", "20",
      ], 30_000);
      expect(logged.exitCode, `log ${hitCount.join(" ")} stderr: ${logged.stderr}`).toBe(0);
      expect(logEvents(logged.stdout).map((event) => Number(event.value) > 0)).toEqual([true, true]);
    }
    const result = await runCli([
      "snapshot",
      "--port", port,
      "--bp", SHADOWED_GLOBAL_AT,
      "--hit-count", "2",
      "--condition", "globalThis === undefined && k > 0",
      "--capture", "k",
      "--timeout", "15",
      "--quiet",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(Number(captureValue(JSON.parse(result.stdout) as SnapshotResult, "k"))).toBeGreaterThan(0);
    expect(await readInspecteeGlobalKeys(fixture.port, "__CFI_HITS")).toEqual([]);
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
    const snapshot = await countInspecteePauses(fixture.port, [
      "snapshot",
      "--port", fixture.port.toString(),
      "--bp", FRAME_AT,
      "--capture", "m",
      "--timeout", "15",
    ]);
    expect(snapshot.result.exitCode, `stderr: ${snapshot.result.stderr}`).toBe(0);
    expect(captureValue(JSON.parse(snapshot.result.stdout) as SnapshotResult, "m")).toBe("7");
    expect(snapshot.result.stderr).toContain("Breakpoint cleanup: cleared 1 of 1; resumed 0 paused losing isolates.");
    expect(snapshot.pauses).toBe(1);

    const watch = await countInspecteePauses(fixture.port, [
      "watch",
      "--port", fixture.port.toString(),
      "--bp", FRAME_AT,
      "--capture", "m",
      "--max-events", "2",
      "--timeout", "15",
    ]);
    expect(watch.result.exitCode, `stderr: ${watch.result.stderr}`).toBe(0);
    expect(watch.result.stdout.trim().split("\n")).toHaveLength(2);
    expect(watch.result.stderr).toContain("breakpoint cleanup: cleared 1 of 1; resumed 0 paused isolates.");
    expect(watch.pauses).toBe(2);
  } finally {
    await fixture.close();
  }
});

test("exception switches pause-on-exceptions off before resuming a line that keeps throwing", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture({
    fixturePath: FRAME_FIXTURE,
    readyText: "frame-scope ready",
    env: { FRAME_SCOPE_BURST: "200", FRAME_SCOPE_THROW: "1" },
  });
  try {
    const { result, pauses } = await countInspecteePauses(fixture.port, [
      "exception",
      "--port", fixture.port.toString(),
      "--type", "caught",
      "--timeout", "15",
    ]);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const snapshot = JSON.parse(result.stdout) as SnapshotResult;
    expect(snapshot.exception?.description).toBe("frame-scope-caught");
    expect(pauses).toBe(1);
  } finally {
    await fixture.close();
  }
});

test("log rejects a --expr that is not a single expression", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "log",
      "--port", fixture.port.toString(),
      "--at", FRAME_AT,
      "--expr", "m;",
      "--duration", "20",
    ], 30_000);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("INVALID_EXPRESSION");
  } finally {
    await fixture.close();
  }
});

test("log accepts an object literal --expr", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "log",
      "--port", fixture.port.toString(),
      "--at", FRAME_AT,
      "--expr", "{ m: m, s: s }",
      "--max-events", "1",
      "--duration", "20",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(logEvents(result.stdout)[0]?.value).toBe(JSON.stringify({ m: 7, s: "local-s" }));
  } finally {
    await fixture.close();
  }
});

test("snapshot --hit-count rejects a --condition that is not a single expression", async () => {
  ensureCliBuilt();
  const fixture = await spawnFrameFixture();
  try {
    const result = await runCli([
      "snapshot",
      "--port", fixture.port.toString(),
      "--bp", FRAME_AT,
      "--hit-count", "2",
      "--condition", "m === 7;",
      "--timeout", "15",
    ], 30_000);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("INVALID_EXPRESSION");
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
