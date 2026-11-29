import { expect, test } from "@playwright/test";

import type { LogpointEvent } from "../../src/logpoint/events.js";

import { ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

test("log streams JSON Lines from a logpoint and stops on duration", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "user.id",
        "--duration",
        "1",
      ],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);

    const lines = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    const events = lines.map((line) => JSON.parse(line) as LogpointEvent);
    for (const event of events) {
      expect(event.at).toBe("fixtures/sample-app.mjs:14");
      expect(typeof event.ts).toBe("string");
      expect(event.value !== undefined || event.error !== undefined).toBe(true);
    }
    // Trailer goes to stderr in JSON mode for agent consumption.
    expect(result.stderr).toContain('"stopped":"duration"');
    const trailer = JSON.parse(result.stderr.trim().split("\n").pop() ?? "{}") as {
      stopped: string;
      emitted: number;
    };
    expect(trailer.stopped).toBe("duration");
    expect(trailer.emitted).toBe(events.length);
    expect(result.stderr).not.toContain('"event":"breakpoint-armed"');
  } finally {
    await fixture.close();
  }
});

test("User can detect compact-default truncation in a log event", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli([
      "log",
      "--port",
      fixture.port.toString(),
      "--at",
      "fixtures/sample-app.mjs:14",
      "--expr",
      '"x".repeat(5000)',
      "--max-events",
      "1",
    ], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const event = JSON.parse(result.stdout.trim()) as LogpointEvent;
    expect(event.value).toHaveLength(4_096);
    expect(event.truncated).toBe(true);
    expect(event.originalLength).toBe(5_000);
  } finally {
    await fixture.close();
  }
});

test("log --expr with a syntax error fails fast with INVALID_EXPRESSION", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const startedAt = Date.now();
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "1 +)",
        "--duration",
        "30",
      ],
      30_000,
    );
    const elapsed = Date.now() - startedAt;
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("INVALID_EXPRESSION");
    expect(elapsed).toBeLessThan(5_000);
  } finally {
    await fixture.close();
  }
});

test("log warns when its native expression or condition looks mutation-capable", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "accumulator.push('logged')",
        "--condition",
        "(counter += 1) >= 0",
        "--max-events",
        "1",
      ],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(result.stderr).toContain("log --expr");
    expect(result.stderr).toContain("log --condition");
    expect(result.stderr).toContain("live inspectee");
  } finally {
    await fixture.close();
  }
});

test("log --max-events stops the stream after N events with stoppedReason='max-events'", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "user.id",
        "--max-events",
        "3",
      ],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const lines = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines.length).toBe(3);
    expect(result.stderr).toContain('"stopped":"max-events"');
  } finally {
    await fixture.close();
  }
});

test("log --condition gates emission to predicate=true hits", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "counter",
        "--condition",
        "counter % 2 === 0",
        "--max-events",
        "2",
      ],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const lines = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines.length).toBe(2);
    for (const line of lines) {
      const event = JSON.parse(line) as LogpointEvent;
      const value = event.value === undefined ? -1 : Number.parseInt(event.value, 10);
      expect(value).toBeGreaterThan(0);
      expect(value % 2).toBe(0);
    }
  } finally {
    await fixture.close();
  }
});

test("log --hit-count starts emitting at the Nth hit", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "counter",
        "--hit-count",
        "5",
        "--max-events",
        "1",
      ],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const lines = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines.length).toBe(1);
    const event = JSON.parse(lines[0] ?? "{}") as LogpointEvent;
    const value = event.value === undefined ? -1 : Number.parseInt(event.value, 10);
    expect(value).toBeGreaterThanOrEqual(5);
  } finally {
    await fixture.close();
  }
});

test("log --condition with a syntax error fails fast with INVALID_EXPRESSION", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const startedAt = Date.now();
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "user.id",
        "--condition",
        "1 +)",
        "--duration",
        "30",
      ],
      30_000,
    );
    const elapsed = Date.now() - startedAt;
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("INVALID_EXPRESSION");
    expect(elapsed).toBeLessThan(5_000);
  } finally {
    await fixture.close();
  }
});

test("log expression that throws emits structured error events without crashing", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      [
        "log",
        "--port",
        fixture.port.toString(),
        "--at",
        "fixtures/sample-app.mjs:14",
        "--expr",
        "userDoesNotExist.field",
        "--duration",
        "1",
      ],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const lines = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const events = lines.map((line) => JSON.parse(line) as LogpointEvent);
    expect(events.length).toBeGreaterThan(0);
    // All events should be tagged as error since the expression always throws.
    for (const event of events) {
      expect(event.error).toBeDefined();
      expect(event.value).toBeUndefined();
    }
  } finally {
    await fixture.close();
  }
});

test("log keeps NaN, -0, BigInt fields, and circular objects in its values", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const run = async (expression: string): Promise<LogpointEvent> => {
      const result = await runCli([
        "log", "--port", fixture.port.toString(), "--at", "fixtures/sample-app.mjs:14", "--expr", expression,
        "--max-events", "1", "--duration", "10",
      ], 30_000);
      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
      return JSON.parse(result.stdout.trim().split("\n")[0] ?? "{}") as LogpointEvent;
    };
    expect(await run("0 / 0")).toMatchObject({ value: "NaN", type: "number" });
    expect(await run("-0")).toMatchObject({ value: "-0", type: "number" });
    const withBigInt = await run("({ id: BigInt(user.id) })");
    expect(JSON.parse(withBigInt.value ?? "null")).toEqual({ id: expect.stringMatching(/^\d+n$/u) as unknown });
    const circular = await run("(() => { const node = { name: user.name }; node.self = node; return node; })()");
    expect(JSON.parse(circular.value ?? "null")).toMatchObject({ self: "[Circular]" });
    // A real Buffer renders as JSON.stringify renders it.
    expect(await run("({ bytes: Buffer.from(\"hi\") })")).toMatchObject({ value: "{\"bytes\":{\"type\":\"Buffer\",\"data\":[104,105]}}" });
  } finally {
    await fixture.close();
  }
});
