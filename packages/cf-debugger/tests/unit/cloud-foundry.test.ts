import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cfApi,
  cfAppExists,
  cfAuth,
  cfEnableSsh,
  cfLogin,
  cfRestartApp,
  cfSshEnabled,
  cfTarget,
  parseSshEnabledOutput,
  readCurrentCfTarget,
} from "../../src/cloud-foundry/commands.js";
import type {
  CfCommand,
  CfExecContext,
} from "../../src/cloud-foundry/execute.js";
import {
  buildEnv,
  DEFAULT_CF_COMMAND_TIMEOUT_MS,
  DEFAULT_CF_OPERATION_TIMEOUT_MS,
  runCf,
} from "../../src/cloud-foundry/execute.js";
import { createStartupDeadline } from "../../src/debug-session/startup-deadline.js";
import { CfDebuggerError } from "../../src/types.js";

interface LoggedCommand {
  readonly args: readonly string[];
  readonly cfColor: string;
  readonly cfHome: string;
  readonly hasAuthPassword: boolean;
  readonly hasAuthUsername: boolean;
}

function retryableCommand(args: readonly string[]): CfCommand {
  return { args, retryPolicy: "retry-transient" };
}

function mutatingCommand(args: readonly string[]): CfCommand {
  return { args, retryPolicy: "mutation" };
}

const FAKE_CF_SOURCE = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const cfHome = process.env.CF_HOME ?? "";
const logPath = process.env.CF_DEBUGGER_TEST_FAKE_LOG;

if (process.env.CF_DEBUGGER_TEST_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}

if (logPath !== undefined && logPath !== "") {
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, JSON.stringify({
    args,
    cfColor: process.env.CF_COLOR ?? "",
    cfHome,
    hasAuthPassword: (process.env.CF_PASSWORD ?? "") !== "",
    hasAuthUsername: (process.env.CF_USERNAME ?? "") !== "",
  }) + "\\n", "utf8");
}

function fail(message) {
  process.stderr.write(message + "\\n");
  process.exit(1);
}

switch (args[0]) {
  case "api": {
    if (process.env.CF_DEBUGGER_TEST_FAIL_API === "1") {
      fail("api unavailable");
    }
    if (process.env.CF_DEBUGGER_TEST_FAIL_API === "long") {
      fail("api unavailable " + "y".repeat(200000));
    }
    if (process.env.CF_DEBUGGER_TEST_FAIL_API === "transient-once") {
      const counterPath = join(cfHome, "api-count.txt");
      const previous = existsSync(counterPath)
        ? Number.parseInt(readFileSync(counterPath, "utf8"), 10)
        : 0;
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(counterPath, String(previous + 1), "utf8");
      if (previous === 0) {
        fail("dial tcp: i/o timeout");
      }
    }
    process.stdout.write("api ok\\n");
    break;
  }
  case "auth": {
    if (process.env.CF_DEBUGGER_TEST_TIMEOUT === "1") {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const counterPath = join(cfHome, "auth-count.txt");
    const previous = existsSync(counterPath)
      ? Number.parseInt(readFileSync(counterPath, "utf8"), 10)
      : 0;
    const next = previous + 1;
    mkdirSync(cfHome, { recursive: true });
    writeFileSync(counterPath, String(next), "utf8");
    const failures = Number.parseInt(process.env.CF_DEBUGGER_TEST_AUTH_FAILURES ?? "0", 10);
    if (next <= failures) {
      fail("error performing request: authentication failed");
    }
    process.stdout.write("auth ok\\n");
    break;
  }
  case "target": {
    process.stdout.write("target ok\\n");
    break;
  }
  case "app": {
    if (args[1] === "missing-app") {
      fail("App not found");
    }
    if (args[1] === "broken-app") {
      fail("connection failed");
    }
    process.stdout.write(args.includes("--guid") ? "00000000-0000-4000-8000-000000000000\\n" : "app ok\\n");
    break;
  }
  case "apps": {
    process.stdout.write("name\\ndemo-app\\n");
    break;
  }
  case "network-test": {
    const counterPath = join(cfHome, "network-count.txt");
    const previous = existsSync(counterPath)
      ? Number.parseInt(readFileSync(counterPath, "utf8"), 10)
      : 0;
    const next = previous + 1;
    mkdirSync(cfHome, { recursive: true });
    writeFileSync(counterPath, String(next), "utf8");
    const failures = Number.parseInt(process.env.CF_DEBUGGER_TEST_NETWORK_FAILURES ?? "0", 10);
    if (next <= failures) {
      fail("dial tcp: i/o timeout");
    }
    process.stdout.write("network ok\\n");
    break;
  }
  case "sleep-test": {
    if (process.env.CF_DEBUGGER_TEST_TIMEOUT === "1") {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    process.stdout.write("sleep ok\\n");
    break;
  }
  case "restart": {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    process.stdout.write("restart ok\\n");
    break;
  }
  case "ssh-enabled": {
    if (args[1] === "missing-app") {
      fail("App 'missing-app' not found.");
    }
    process.stdout.write("ssh support is disabled for app '" + args[1] + "'.\\nssh is disabled for app\\n");
    break;
  }
  case "enable-ssh": {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    process.stdout.write("enable ssh ok\\n");
    break;
  }
  case "descendant-holds-output": {
    const descendant = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 2000)"],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    descendant.unref();
    process.exit(1);
    break;
  }
  case "stdout-noise": {
    process.stdout.write("app-502 says gateway timeout\\n");
    fail("permanent failure");
    break;
  }
  case "stderr-noise": {
    fail("application timeout for job 502");
    break;
  }
  default: {
    fail("unsupported command: " + (args[0] ?? ""));
  }
}
`;

async function readLog(logPath: string): Promise<readonly LoggedCommand[]> {
  const raw = await readFile(logPath, "utf8").catch(() => "");
  return raw
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LoggedCommand);
}

async function createHangingMutationCf(
  directory: string,
): Promise<{ readonly command: string; readonly logPath: string }> {
  const command = join(directory, "hanging-mutation-cf.sh");
  const mutationLogPath = join(directory, "mutation-commands.log");
  await writeFile(
    command,
    "#!/bin/sh\nprintf '%s\\n' \"$1\" >> \"$CF_DEBUGGER_TEST_MUTATION_LOG\"\nsleep 2\n",
    "utf8",
  );
  await chmod(command, 0o755);
  return { command, logPath: mutationLogPath };
}

describe("cloud-foundry command wrappers", () => {
  let tempDir: string;
  let fakeCfPath: string;
  let logPath: string;
  let context: CfExecContext;
  let originalLog: string | undefined;
  let originalAuthFailures: string | undefined;
  let originalFailApi: string | undefined;
  let originalNetworkFailures: string | undefined;
  let originalTimeout: string | undefined;
  let originalIgnoreSigterm: string | undefined;

  beforeEach(async () => {
    originalLog = process.env["CF_DEBUGGER_TEST_FAKE_LOG"];
    originalAuthFailures = process.env["CF_DEBUGGER_TEST_AUTH_FAILURES"];
    originalFailApi = process.env["CF_DEBUGGER_TEST_FAIL_API"];
    originalNetworkFailures = process.env["CF_DEBUGGER_TEST_NETWORK_FAILURES"];
    originalTimeout = process.env["CF_DEBUGGER_TEST_TIMEOUT"];
    originalIgnoreSigterm = process.env["CF_DEBUGGER_TEST_IGNORE_SIGTERM"];
    tempDir = await mkdtemp(join(tmpdir(), "cf-debugger-cf-unit-"));
    fakeCfPath = join(tempDir, "fake-cf.mjs");
    logPath = join(tempDir, "commands.log");
    await writeFile(fakeCfPath, FAKE_CF_SOURCE, "utf8");
    await chmod(fakeCfPath, 0o755);
    process.env["CF_DEBUGGER_TEST_FAKE_LOG"] = logPath;
    delete process.env["CF_DEBUGGER_TEST_AUTH_FAILURES"];
    delete process.env["CF_DEBUGGER_TEST_FAIL_API"];
    delete process.env["CF_DEBUGGER_TEST_NETWORK_FAILURES"];
    delete process.env["CF_DEBUGGER_TEST_TIMEOUT"];
    delete process.env["CF_DEBUGGER_TEST_IGNORE_SIGTERM"];
    context = { cfHome: join(tempDir, "cf-home"), command: fakeCfPath };
  });

  afterEach(async () => {
    if (originalLog === undefined) {
      delete process.env["CF_DEBUGGER_TEST_FAKE_LOG"];
    } else {
      process.env["CF_DEBUGGER_TEST_FAKE_LOG"] = originalLog;
    }
    if (originalAuthFailures === undefined) {
      delete process.env["CF_DEBUGGER_TEST_AUTH_FAILURES"];
    } else {
      process.env["CF_DEBUGGER_TEST_AUTH_FAILURES"] = originalAuthFailures;
    }
    if (originalFailApi === undefined) {
      delete process.env["CF_DEBUGGER_TEST_FAIL_API"];
    } else {
      process.env["CF_DEBUGGER_TEST_FAIL_API"] = originalFailApi;
    }
    if (originalNetworkFailures === undefined) {
      delete process.env["CF_DEBUGGER_TEST_NETWORK_FAILURES"];
    } else {
      process.env["CF_DEBUGGER_TEST_NETWORK_FAILURES"] = originalNetworkFailures;
    }
    if (originalTimeout === undefined) {
      delete process.env["CF_DEBUGGER_TEST_TIMEOUT"];
    } else {
      process.env["CF_DEBUGGER_TEST_TIMEOUT"] = originalTimeout;
    }
    if (originalIgnoreSigterm === undefined) {
      delete process.env["CF_DEBUGGER_TEST_IGNORE_SIGTERM"];
    } else {
      process.env["CF_DEBUGGER_TEST_IGNORE_SIGTERM"] = originalIgnoreSigterm;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it("runs CF commands with the isolated CF home", async () => {
    await expect(runCf(retryableCommand(["apps"]), context, {
      env: { CF_COLOR: "true", CF_HOME: join(tempDir, "attacker-home") },
    })).resolves.toBe("name\ndemo-app\n");

    const commands = await readLog(logPath);
    expect(commands).toEqual([{
      args: ["apps"],
      cfColor: "false",
      cfHome: context.cfHome,
      hasAuthPassword: false,
      hasAuthUsername: false,
    }]);
  });

  it("bounds individual commands and the overall retry operation", () => {
    expect(DEFAULT_CF_COMMAND_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_CF_OPERATION_TIMEOUT_MS).toBe(300_000);
  });

  it("retries transient network errors and reports the shared budget", async () => {
    process.env["CF_DEBUGGER_TEST_NETWORK_FAILURES"] = "1";
    const retries: {
      readonly attempt: number;
      readonly command: string;
      readonly delayMs: number;
      readonly remainingMs: number;
    }[] = [];
    await runCf(retryableCommand(["network-test", "sensitive-target"]), {
      ...context,
      sensitiveValues: ["sensitive-target"],
      onRetry: (status): void => {
        retries.push(status);
      },
    });

    const commands = await readLog(logPath);
    expect(commands.map((entry) => entry.args[0])).toEqual(["network-test", "network-test"]);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      attempt: 1,
      command: "cf network-test <redacted>",
      delayMs: 1000,
    });
    expect(retries[0]?.remainingMs).toBeGreaterThan(1000);
    expect(retries[0]?.remainingMs).toBeLessThanOrEqual(DEFAULT_CF_OPERATION_TIMEOUT_MS);
  });

  it.each([800, 2_200, 4_500])(
    "never retries a mutating command within a %dms operation budget",
    async (retryBudgetMs) => {
      const mutation = await createHangingMutationCf(tempDir);
      await expect(runCf(mutatingCommand(["restart", "demo-app"]), {
        ...context,
        command: mutation.command,
      }, {
        env: { CF_DEBUGGER_TEST_MUTATION_LOG: mutation.logPath },
        retryBudgetMs,
        timeoutMs: 300,
      })).rejects.toMatchObject({
        code: "CF_MUTATION_TIMEOUT",
      });

      const commands = await readFile(mutation.logPath, "utf8");
      expect(commands.trim().split("\n")).toEqual(["restart"]);
    },
  );

  it("explains that a timed-out mutation may still be completing remotely", async () => {
    const mutation = await createHangingMutationCf(tempDir);
    await expect(runCf(mutatingCommand(["restart", "demo-app"]), {
      ...context,
      command: mutation.command,
    }, {
      env: { CF_DEBUGGER_TEST_MUTATION_LOG: mutation.logPath },
      retryBudgetMs: 2_200,
      timeoutMs: 300,
    })).rejects.toMatchObject({
      code: "CF_MUTATION_TIMEOUT",
      message: expect.stringMatching(/may still be completing.*check the application state/i),
    });
  });

  it("preserves the mutation diagnostic when the real startup deadline is shorter than its cap", async () => {
    const mutation = await createHangingMutationCf(tempDir);
    const deadline = createStartupDeadline(1_200);
    try {
      await expect(runCf(mutatingCommand(["restart", "demo-app"]), {
        ...context,
        command: mutation.command,
        deadlineAt: deadline.expiresAt,
        signal: deadline.signal,
        startupTimeoutMs: deadline.timeoutMs,
      }, {
        env: { CF_DEBUGGER_TEST_MUTATION_LOG: mutation.logPath },
        timeoutMs: 600,
      })).rejects.toMatchObject({
        code: "CF_MUTATION_TIMEOUT",
        message: expect.stringMatching(/may still be completing/i),
      });
      const commands = await readFile(mutation.logPath, "utf8");
      expect(commands.trim().split("\n")).toEqual(["restart"]);
    } finally {
      deadline.dispose();
    }
  });

  it.each([
    ["enable-ssh", cfEnableSsh],
    ["restart", cfRestartApp],
  ] as const)(
    "declares %s as a non-retryable mutation",
    async (verb, invoke) => {
      await expect(invoke("demo-app", {
        ...context,
        deadlineAt: Date.now() + 900,
        startupTimeoutMs: 900,
      })).rejects.toMatchObject({
        code: "CF_MUTATION_TIMEOUT",
      });

      const commands = await readLog(logPath);
      expect(commands.map((entry) => entry.args[0])).toEqual([verb]);
    },
  );

  it("keeps retrying transient failures for a declared retryable wrapper", async () => {
    process.env["CF_DEBUGGER_TEST_FAIL_API"] = "transient-once";

    await expect(cfApi("https://api.example.com", context)).resolves.toBeUndefined();

    const commands = await readLog(logPath);
    expect(commands.map((entry) => entry.args[0])).toEqual(["api", "api"]);
  });

  it("stops retrying when the overall operation budget cannot fit another attempt", async () => {
    process.env["CF_DEBUGGER_TEST_NETWORK_FAILURES"] = "100";
    const startedAt = Date.now();
    await expect(runCf(retryableCommand(["network-test"]), context, {
      retryBudgetMs: 800,
    })).rejects.toMatchObject({
      code: "CF_CLI_TIMEOUT",
    });

    const commands = await readLog(logPath);
    expect(commands.map((entry) => entry.args[0])).toEqual(["network-test"]);
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  it("clamps a hanging child attempt to the remaining overall budget", async () => {
    process.env["CF_DEBUGGER_TEST_TIMEOUT"] = "1";
    process.env["CF_DEBUGGER_TEST_IGNORE_SIGTERM"] = "1";
    const startedAt = Date.now();
    await expect(runCf(retryableCommand(["sleep-test"]), context, {
      retryBudgetMs: 250,
      timeoutMs: 60_000,
    })).rejects.toMatchObject({
      code: "CF_CLI_TIMEOUT",
    });

    const commands = await readLog(logPath);
    expect(commands.length).toBeLessThanOrEqual(1);
    expect(Date.now() - startedAt).toBeLessThan(1200);
  });

  it("does not wait for a wrapper descendant that inherits command output", async () => {
    const startedAt = Date.now();
    await expect(runCf(retryableCommand(["descendant-holds-output"]), context, {
      retryBudgetMs: 250,
      timeoutMs: 250,
    })).rejects.toMatchObject({
      code: "CF_CLI_TIMEOUT",
    });

    expect(Date.now() - startedAt).toBeLessThan(1200);
  });

  it("reports a shared startup deadline with the active phase", async () => {
    process.env["CF_DEBUGGER_TEST_TIMEOUT"] = "1";
    const startedAt = Date.now();
    await expect(runCf(retryableCommand(["sleep-test"]), {
      ...context,
      deadlineAt: Date.now() + 250,
      phase: "authentication",
      startupTimeoutMs: 250,
    }, {
      timeoutMs: 60_000,
    })).rejects.toMatchObject({
      code: "STARTUP_TIMEOUT",
      message: expect.stringContaining("authentication"),
    });
    expect(Date.now() - startedAt).toBeLessThan(1200);
    expect((await readLog(logPath)).length).toBeLessThanOrEqual(1);
  });

  it("does not retry arbitrary timeout or 502 text from command output", async () => {
    await expect(runCf(retryableCommand(["stdout-noise"]), context)).rejects.toMatchObject({
      code: "CF_CLI_FAILED",
    });
    await expect(runCf(retryableCommand(["stderr-noise"]), context)).rejects.toMatchObject({
      code: "CF_CLI_FAILED",
    });

    const commands = await readLog(logPath);
    expect(commands.map((entry) => entry.args[0])).toEqual(["stdout-noise", "stderr-noise"]);
  });

  it("does not start a CF command when the caller already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(runCf(
      retryableCommand(["apps"]),
      { ...context, signal: controller.signal },
    )).rejects.toMatchObject({
      code: "ABORTED",
    });
    await expect(readLog(logPath)).resolves.toEqual([]);
  });

  it("terminates an active CF command when the caller aborts", async () => {
    process.env["CF_DEBUGGER_TEST_TIMEOUT"] = "1";
    const controller = new AbortController();
    const running = runCf(
      retryableCommand(["sleep-test"]),
      { ...context, signal: controller.signal },
      60_000,
    );
    setTimeout(() => {
      controller.abort();
    }, 25);

    await expect(running).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("interrupts a transient-failure retry delay when the caller aborts", async () => {
    process.env["CF_DEBUGGER_TEST_NETWORK_FAILURES"] = "2";
    const controller = new AbortController();
    const startedAt = Date.now();
    const running = runCf(
      retryableCommand(["network-test"]),
      { ...context, signal: controller.signal },
    );
    setTimeout(() => {
      controller.abort();
    }, 500);

    await expect(running).rejects.toMatchObject({ code: "ABORTED" });
    expect(Date.now() - startedAt).toBeLessThan(900);
    expect((await readLog(logPath)).length).toBeLessThanOrEqual(1);
  });

  it("passes api and target arguments through the wrapper", async () => {
    await cfApi("https://api.example.com", context);
    await cfTarget("org-a", "dev", context);

    const commands = await readLog(logPath);
    expect(commands.map((entry) => entry.args)).toEqual([
      ["api", "https://api.example.com"],
      ["target", "-o", "org-a", "-s", "dev"],
    ]);
  });

  it("does not retry rejected credentials even when the message has a transport prefix", async () => {
    process.env["CF_DEBUGGER_TEST_AUTH_FAILURES"] = "2";

    await expect(
      cfAuth("user@example.com", "opaque-value", context),
    ).rejects.toMatchObject({ code: "CF_AUTH_FAILED" });

    const commands = await readLog(logPath);
    expect(commands.map((entry) => entry.args[0])).toEqual(["auth"]);
  });

  it("passes auth credentials only through the child environment", async () => {
    await cfAuth("user@example.com", "opaque-value", context);

    const commands = await readLog(logPath);
    expect(commands).toEqual([{
      args: ["auth"],
      cfColor: "false",
      cfHome: context.cfHome,
      hasAuthPassword: true,
      hasAuthUsername: true,
    }]);
  });

  it("preserves a caller abort while authentication is in flight", async () => {
    process.env["CF_DEBUGGER_TEST_TIMEOUT"] = "1";
    const controller = new AbortController();
    const running = cfAuth("user@example.com", "opaque-value", {
      ...context,
      signal: controller.signal,
    });

    try {
      await vi.waitFor(async () => {
        expect(await readLog(logPath)).toHaveLength(1);
      });
    } finally {
      controller.abort();
      await expect(running).rejects.toMatchObject({ code: "ABORTED" });
    }

    expect(await readLog(logPath)).toHaveLength(1);
  });

  it("wraps API failures as login failures", async () => {
    process.env["CF_DEBUGGER_TEST_FAIL_API"] = "1";

    await expect(
      cfLogin("https://api.example.com", "user@example.com", "opaque-value", context),
    ).rejects.toMatchObject({
      code: "CF_LOGIN_FAILED",
    });
  });

  it("bounds a failing cf command's output in its message and its transport details", async () => {
    // Both carried the whole stderr, up to the 16 MiB buffer, and the CLI prints both.
    process.env["CF_DEBUGGER_TEST_FAIL_API"] = "long";

    const failure: unknown = await cfApi("https://api.example.com", context).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toMatchObject({ code: "CF_CLI_FAILED" });
    const message = failure instanceof Error ? failure.message : "";
    expect(message).toContain("api unavailable");
    expect(message.length).toBeLessThan(4_200);
    expect(message.endsWith("…")).toBe(true);
    const stderr = failure instanceof CfDebuggerError ? failure.stderr ?? "" : "";
    expect(stderr.length).toBe(4_097);
  });

  it("preserves caller abort errors through CF command wrappers", async () => {
    const controller = new AbortController();
    controller.abort();
    const abortedContext = { ...context, signal: controller.signal };

    await expect(
      cfLogin("https://api.example.com", "user@example.com", "opaque-value", abortedContext),
    ).rejects.toMatchObject({ code: "ABORTED" });
    await expect(cfTarget("org-a", "dev", abortedContext)).rejects.toMatchObject({ code: "ABORTED" });
    await expect(cfEnableSsh("demo-app", abortedContext)).rejects.toMatchObject({ code: "ABORTED" });
    await expect(cfSshEnabled("demo-app", abortedContext)).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("redacts auth credentials from CF command failures", async () => {
    process.env["CF_DEBUGGER_TEST_AUTH_FAILURES"] = "3";
    const password = "phase2-sensitive-value";

    await expect(cfAuth("user@example.com", password, context)).rejects.toMatchObject({
      code: "CF_AUTH_FAILED",
      message: expect.not.stringContaining(password),
      stderr: expect.not.stringContaining(password),
    });
  }, 10_000);

  it("normalizes sensitive values before redacting overlapping failure text", async () => {
    await expect(runCf(retryableCommand(["abcdef"]), context, {
      sensitiveValues: ["", "abc", "abcdef", "abc"],
    })).rejects.toMatchObject({
      code: "CF_CLI_FAILED",
      message: expect.not.stringContaining("abcdef"),
      stderr: "unsupported command: <redacted>",
    });
  });

  it("maps app not-found output to false and rethrows unrelated app errors", async () => {
    await expect(cfAppExists("missing-app", context)).resolves.toBe(false);
    await expect(cfAppExists("broken-app", context)).rejects.toMatchObject({
      code: "CF_CLI_FAILED",
    });
  });

  it("probes SSH enablement with cf ssh-enabled and keeps the disabling layer", async () => {
    await expect(cfSshEnabled("demo-app", context)).resolves.toEqual({
      state: "disabled",
      disabledScope: "app",
    });

    expect((await readLog(logPath)).map((command) => command.args)).toEqual([
      ["ssh-enabled", "demo-app"],
    ]);
  });

  it("reports an unknown SSH state, never a disabled one, when the probe itself fails", async () => {
    await expect(cfSshEnabled("missing-app", context)).resolves.toEqual({
      state: "unknown",
      detail: expect.stringContaining("App 'missing-app' not found."),
    });
  });

  it("checks app existence with a GUID-only lookup instead of the full app summary", async () => {
    await expect(cfAppExists("demo-app", context)).resolves.toBe(true);

    expect((await readLog(logPath)).map((command) => command.args)).toEqual([
      ["app", "demo-app", "--guid"],
    ]);
  });
});

describe("cf child process environment", () => {
  const credentialNames = ["SAP_EMAIL", "SAP_PASSWORD", "CF_USERNAME", "CF_PASSWORD"] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of credentialNames) {
      saved.set(name, process.env[name]);
      process.env[name] = `${name.toLowerCase()}-sentinel`;
    }
  });

  afterEach(() => {
    for (const name of credentialNames) {
      const value = saved.get(name);
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name);
      } else {
        process.env[name] = value;
      }
    }
  });

  it("keeps SAP and CF credentials out of every cf child's inherited environment", () => {
    // Windows treats environment names case-insensitively.
    process.env["Sap_Password"] = "mixed-case-sentinel";
    const env = buildEnv("/tmp/cf-home-under-test");
    Reflect.deleteProperty(process.env, "Sap_Password");

    for (const name of [...credentialNames, "Sap_Password"]) {
      expect(env[name], name).toBeUndefined();
    }
    expect(env["CF_HOME"]).toBe("/tmp/cf-home-under-test");
    expect(env["CF_COLOR"]).toBe("false");
    expect(env["PATH"]).toBe(process.env["PATH"]);
  });

  it("keeps credentials out of the current-target read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-debugger-target-env-"));
    const logPath = join(dir, "env.log");
    const script = join(dir, "fake-cf.mjs");
    await writeFile(script, [
      "#!/usr/bin/env node",
      "import { appendFileSync } from \"node:fs\";",
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(["SAP_EMAIL", "SAP_PASSWORD", ` +
        "\"CF_USERNAME\", \"CF_PASSWORD\"].filter((name) => process.env[name] !== undefined)));",
      "process.stdout.write(\"API endpoint: https://api.cf.eu10.hana.ondemand.com\\norg: org-a\\nspace: dev\\n\");",
    ].join("\n"));
    await chmod(script, 0o755);
    try {
      await readCurrentCfTarget({ command: script });
      expect(JSON.parse(await readFile(logPath, "utf8"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("masks credentials in a failed current-target read and bounds its text", async () => {
    // cf target may print whoever is logged in; its failure text reaches the CLI's error details.
    const dir = await mkdtemp(join(tmpdir(), "cf-debugger-target-fail-"));
    const script = join(dir, "fake-cf.mjs");
    await writeFile(script, [
      "#!/usr/bin/env node",
      "process.stderr.write(\"FAILED target for target-sentinel@example.com / target-sentinel-pw\\n\");",
      // cf may print the user name in another letter case than the one the user typed.
      "process.stderr.write(\"user: TARGET-SENTINEL@EXAMPLE.COM cf-user-sentinel cf-pass-sentinel\\n\");",
      // Repeated so that the cut falls inside an occurrence, which must already be masked by then.
      "process.stderr.write(\"Qz9-lower-name-Qz9\".repeat(1000));",
      "process.exit(1);",
    ].join("\n"));
    await chmod(script, 0o755);
    const credentials = {
      SAP_EMAIL: "target-sentinel@example.com",
      SAP_PASSWORD: "target-sentinel-pw",
      CF_USERNAME: "cf-user-sentinel",
      CF_PASSWORD: "cf-pass-sentinel",
      // Environment names are case-insensitive on Windows.
      cf_password: "Qz9-lower-name-Qz9",
    };
    const saved = Object.fromEntries(
      Object.keys(credentials).map((name) => [name, process.env[name]] as const),
    );
    Object.assign(process.env, credentials);
    try {
      const failure: unknown = await readCurrentCfTarget({ command: script }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: "CF_TARGET_FAILED" });
      const message = failure instanceof Error ? failure.message : "";
      expect(message).toContain("FAILED target for <redacted> / <redacted>");
      expect(message).toContain("user: <redacted> <redacted> <redacted>");
      expect(message.toLowerCase()).not.toMatch(/sentinel|qz9/);
      // Exactly 4096 characters of detail, then the cut mark, inside a mask rather than a credential.
      expect(message).toHaveLength("cf target failed: ".length + 4_096 + 1);
      expect(message).toMatch(/(?:<[a-z]*|>)…$/);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          Reflect.deleteProperty(process.env, name);
        } else {
          process.env[name] = value;
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps credentials a library caller passes in env out of the cf target child and its error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-debugger-target-lib-env-"));
    const logPath = join(dir, "env.log");
    const script = join(dir, "fake-cf.mjs");
    await writeFile(script, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from \"node:fs\";",
      `writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(["SAP_PASSWORD", "CF_PASSWORD"]` +
        ".filter((name) => process.env[name] !== undefined)));",
      "process.stderr.write(\"FAILED with lib-only-secret-1 and lib-only-secret-2\\n\");",
      "process.exit(1);",
    ].join("\n"));
    await chmod(script, 0o755);
    try {
      const failure: unknown = await readCurrentCfTarget({
        command: script,
        env: { SAP_PASSWORD: "lib-only-secret-1", CF_PASSWORD: "lib-only-secret-2" },
      }).then(() => undefined, (error: unknown) => error);
      expect(JSON.parse(await readFile(logPath, "utf8"))).toEqual([]);
      const message = failure instanceof Error ? failure.message : "";
      expect(message).toContain("FAILED with <redacted> and <redacted>");
      expect(message).not.toContain("lib-only-secret");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still hands cf auth its credentials explicitly through the environment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-debugger-auth-env-"));
    const logPath = join(dir, "env.log");
    const script = join(dir, "fake-cf.mjs");
    await writeFile(script, [
      "#!/usr/bin/env node",
      "import { appendFileSync } from \"node:fs\";",
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({`,
      "  args: process.argv.slice(2),",
      "  username: process.env.CF_USERNAME ?? null,",
      "  hasPassword: process.env.CF_PASSWORD === \"explicit-password\",",
      "  sapPassword: process.env.SAP_PASSWORD ?? null,",
      "}) + \"\\n\");",
    ].join("\n"));
    await chmod(script, 0o755);
    try {
      await cfAuth("explicit@example.com", "explicit-password", { cfHome: dir, command: script });
      const [entry] = (await readFile(logPath, "utf8")).trim().split("\n").map(
        (line) => JSON.parse(line) as Record<string, unknown>,
      );
      expect(entry).toEqual({
        args: ["auth"],
        username: "explicit@example.com",
        hasPassword: true,
        sapPassword: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("cf ssh-enabled output parsing", () => {
  it.each([
    ["ssh support is enabled for app 'demo-app'.\n", { state: "enabled" }],
    ["ssh support is disabled for app 'demo-app'.\nssh is disabled for app\n", {
      state: "disabled",
      disabledScope: "app",
    }],
    ["ssh support is disabled for app 'demo-app'.\nssh is disabled for space 'dev'\n", {
      state: "disabled",
      disabledScope: "space",
    }],
    ["ssh support is disabled for app 'demo-app'.\nssh is disabled globally\n", {
      state: "disabled",
      disabledScope: "global",
    }],
    ["ssh support is disabled for app 'demo-app'.\r\nssh is disabled for app\r\n", {
      state: "disabled",
      disabledScope: "app",
    }],
    // Cloud Controller releases before October 2019 return these reasons.
    ["ssh support is disabled for app 'demo-app'.\nDisabled for app\n", {
      state: "disabled",
      disabledScope: "app",
    }],
    ["ssh support is disabled for app 'demo-app'.\nDisabled for space dev\n", {
      state: "disabled",
      disabledScope: "space",
    }],
    ["ssh support is disabled for app 'demo-app'.\nDisabled globally\n", {
      state: "disabled",
      disabledScope: "global",
    }],
    ["ssh support is disabled for 'demo-app'\n", { state: "disabled" }],
    ["SSH support is enabled\n", { state: "enabled" }],
    ["ssh support is disabled for app 'ssh support is enabled'.\nssh is disabled for app\n", {
      state: "disabled",
      disabledScope: "app",
    }],
    ["Getting info for app demo-app...\nOK\n", { state: "unknown" }],
    ["", { state: "unknown" }],
  ] as const)("parses %j", (stdout, expected) => {
    expect(parseSshEnabledOutput(stdout)).toEqual(expected);
  });
});
