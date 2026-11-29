import { spawn } from "node:child_process";

import { expect, test } from "@playwright/test";

import { CLI_PATH, ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

test("eval prints a primitive value", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      ["eval", "--port", fixture.port.toString(), "--expr", "1 + 2", "--no-json"],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(result.stdout.trim()).toBe("3");
  } finally {
    await fixture.close();
  }
});

test("eval stops at once on SIGINT while the expression is still running", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  // Blocks the fixture's main thread for 4 s; it says when it starts.
  const busy = "process.stdout.write('busy\\n'); const end = Date.now() + 4000; while (Date.now() < end) {} 1";
  const cli = spawn(process.execPath, [CLI_PATH, "eval", "--port", fixture.port.toString(), "--expr", busy], {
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
  try {
    await new Promise<void>((resolveBusy) => {
      fixture.child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("busy")) {
          resolveBusy();
        }
      });
    });
    const signalledAt = Date.now();
    cli.kill("SIGINT");
    const exitCode = await exited;
    expect(Date.now() - signalledAt).toBeLessThan(2_000);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Error [ABORTED]");
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) {
      cli.kill("SIGKILL");
    }
    await fixture.close();
  }
});

test("eval lets the target exit at once when the expression makes it exit", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  const fixtureExited = new Promise<void>((resolveExit) => {
    fixture.child.once("exit", () => {
      resolveExit();
    });
  });
  try {
    const started = Date.now();
    // Before, the target waited for this client until the 60 s request timeout.
    const result = await runCli(["eval", "--port", fixture.port.toString(), "--expr", "process.exit(0)"], 20_000);
    await fixtureExited;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Error [INSPECTOR_CONNECTION_FAILED]: The target process is exiting");
  } finally {
    await fixture.close();
  }
});

test("eval waits for a promise, and a rejected one fails eval instead of the target", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const port = fixture.port.toString();
    const resolved = await runCli(["eval", "--port", port, "--expr", "Promise.resolve(42)", "--no-json"], 30_000);
    expect(resolved.exitCode, resolved.stderr).toBe(0);
    expect(resolved.stdout.trim()).toBe("42");
    // An unhandled rejection would end the target's process.
    const rejected = await runCli(["eval", "--port", port, "--expr", "Promise.reject(new Error(\"nope\"))", "--no-json"], 30_000);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr).toContain("nope");
    const alive = await runCli(["eval", "--port", port, "--expr", "1 + 1", "--no-json"], 30_000);
    expect(alive.stdout.trim()).toBe("2");
    expect(fixture.child.exitCode).toBeNull();
  } finally {
    await fixture.close();
  }
});

test("eval names a thrown or rejected value that is no Error", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const port = fixture.port.toString();
    const cases: readonly (readonly [string, string])[] = [
      ["Promise.reject(\"boom\")", "Uncaught (in promise) \"boom\""],
      ["Promise.reject(null)", "Uncaught (in promise) null"],
      ["Promise.reject()", "Uncaught (in promise) undefined"],
      ["Promise.reject(7n)", "Uncaught (in promise) 7n"],
      ["(() => { throw 42; })()", "Uncaught 42"],
    ];
    for (const [expression, expected] of cases) {
      const result = await runCli(["eval", "--port", port, "--expr", expression, "--no-json"], 30_000);
      expect(result.exitCode, expression).toBe(1);
      expect(result.stderr.trim(), expression).toBe(expected);
    }
  } finally {
    await fixture.close();
  }
});

test("eval warns before running a mutation-capable expression", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      ["eval", "--port", fixture.port.toString(), "--expr", "globalThis.__probe = 7"],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    expect(result.stderr).toContain("eval --expr");
    expect(result.stderr).toContain("live inspectee");
  } finally {
    await fixture.close();
  }
});


test("list-scripts filters script URLs", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      ["list-scripts", "--port", fixture.port.toString(), "--filter", "sample-app\\.mjs"],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const parsed = JSON.parse(result.stdout) as readonly { url?: string }[];
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.every((entry) => entry.url?.includes("sample-app.mjs") === true)).toBe(true);
  } finally {
    await fixture.close();
  }
});

test("list-targets emits selectable inspector target indices", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(["list-targets", "--port", fixture.port.toString()], 30_000);
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const parsed = JSON.parse(result.stdout) as readonly {
      index?: number;
      likelyWorker?: boolean;
      webSocketDebuggerUrl?: string;
      workers?: readonly unknown[];
    }[];
    expect(parsed[0]?.index).toBe(0);
    expect(parsed[0]?.likelyWorker).toBe(false);
    expect(typeof parsed[0]?.webSocketDebuggerUrl).toBe("string");
    expect(parsed[0]?.workers).toEqual([]);
    expect(result.stderr).toContain("1 raw inspector target; 0 workers");
    expect(result.stderr).toContain("only the main inspector target is reachable");
    expect(result.stderr).toContain("ensure the worker is alive");
    expect(result.stderr).toContain("separate inspector port");
  } finally {
    await fixture.close();
  }
});

test("eval surfaces evaluation errors", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      ["eval", "--port", fixture.port.toString(), "--expr", "undefinedReference", "--no-json"],
      30_000,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("undefinedReference");
  } finally {
    await fixture.close();
  }
});

test("eval exits non-zero for JSON-mode evaluation errors", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      ["eval", "--port", fixture.port.toString(), "--expr", "undefinedReference"],
      30_000,
    );
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout) as { exceptionDetails?: unknown };
    expect(parsed.exceptionDetails).toBeDefined();
  } finally {
    await fixture.close();
  }
});

test("attach reports the inspector version", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      ["attach", "--port", fixture.port.toString()],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const parsed = JSON.parse(result.stdout) as { browser?: string; protocolVersion?: string };
    expect(typeof parsed.browser).toBe("string");
    expect(typeof parsed.protocolVersion).toBe("string");
  } finally {
    await fixture.close();
  }
});

test("list-scripts emits at least one entry", async () => {
  ensureCliBuilt();
  const fixture = await spawnFixture();
  try {
    const result = await runCli(
      ["list-scripts", "--port", fixture.port.toString()],
      30_000,
    );
    expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
    const parsed = JSON.parse(result.stdout) as readonly { url?: string }[];
    expect(Array.isArray(parsed)).toBe(true);
    const hasFixture = parsed.some((entry) => entry.url?.includes("sample-app.mjs") === true);
    expect(hasFixture).toBe(true);
  } finally {
    await fixture.close();
  }
});
