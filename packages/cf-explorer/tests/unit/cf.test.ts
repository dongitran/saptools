import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cfApp,
  cfEnableSsh,
  cfRestartApp,
  cfSshEnabled,
  cfSshOneShot,
  internals,
  isInstanceNotFoundMessage,
  isSshDisabledMessage,
  prepareCfCliSession,
  runCfCommand,
  spawnPersistentSshShell,
} from "../../src/cf/client.js";
import { MAX_TIMER_MS } from "../../src/core/limits.js";

describe("CF command runner", () => {
  let cfHomeDir: string;

  beforeEach(async () => {
    cfHomeDir = await mkdtemp(join(tmpdir(), "cf-explorer-cf-"));
  });

  afterEach(async () => {
    await rm(cfHomeDir, { recursive: true, force: true });
  });

  it("strips SAP credentials from normal child-process environments", () => {
    const env = internals.buildChildEnv({
      cfHomeDir,
      env: {
        SAP_EMAIL: "user@example.com",
        SAP_PASSWORD: "secret",
        CF_USERNAME: "user@example.com",
        CF_PASSWORD: "secret",
        KEEP_ME: "yes",
      },
    });
    expect(env["SAP_EMAIL"]).toBeUndefined();
    expect(env["SAP_PASSWORD"]).toBeUndefined();
    expect(env["CF_USERNAME"]).toBeUndefined();
    expect(env["CF_PASSWORD"]).toBeUndefined();
    expect(env["KEEP_ME"]).toBe("yes");
    expect(env["CF_HOME"]).toBe(cfHomeDir);
  });

  it("does not include generated remote SSH scripts in command descriptions", () => {
    const description = internals.describeCfCommand([
      "ssh",
      "demo-app",
      "--process",
      "web",
      "-i",
      "0",
      "-c",
      "CFX_TEXT='private-needle'",
    ]);
    expect(description).toBe("cf ssh demo-app --process web -i 0 -c [remote script]");
    expect(description).not.toContain("private-needle");
  });

  it("runs local commands through argument arrays", async () => {
    const result = await runCfCommand(["--version"], { cfBin: process.execPath, cfHomeDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(process.version);
  });

  it("prepares CF CLI sessions with scoped auth credentials", async () => {
    const cfBin = await writeFakeCf();
    const prepared = await prepareCfCliSession(
      {
        region: "custom",
        org: "org",
        space: "dev",
        app: "demo-app",
        apiEndpoint: "https://api.example.test",
      },
      cfHomeDir,
      {
        cfBin,
        credentials: { email: "user@example.com", password: "secret" },
      },
    );
    expect(prepared.context.credentials?.email).toBe("user@example.com");
  });

  it("prepares CF CLI sessions with the CF binary named in the runtime env and the caller's abort signal", async () => {
    const cfBin = join(cfHomeDir, "logging-cf.mjs");
    await writeFile(cfBin, [
      "import { appendFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "appendFileSync(join(process.env.CF_HOME, 'calls.log'), `${process.argv.slice(2).join(' ')}\\n`);",
      "if (process.argv[2] === 'auth' && (!process.env.CF_USERNAME || !process.env.CF_PASSWORD)) process.exit(9);",
      "process.stdout.write('OK\\n');",
    ].join("\n"), "utf8");
    const controller = new AbortController();

    const prepared = await prepareCfCliSession(
      { region: "custom", org: "org", space: "dev", app: "demo-app", apiEndpoint: "https://api.example.test" },
      cfHomeDir,
      {
        env: { CF_EXPLORER_CF_BIN: cfBin },
        credentials: { email: "user@example.com", password: "secret" },
        signal: controller.signal,
      },
    );

    expect(prepared.context).not.toHaveProperty("cfBin");
    expect(prepared.context.env).toEqual({ CF_EXPLORER_CF_BIN: cfBin });
    expect(prepared.context.signal).toBe(controller.signal);
    await expect(readFile(join(cfHomeDir, "calls.log"), "utf8")).resolves.toBe(
      "api https://api.example.test\nauth\ntarget -o org -s dev\n",
    );
  });

  it("does not schedule retries when the CF CLI cannot be spawned", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(runCfCommand(["app", "demo-app"], { cfBin: join(cfHomeDir, "missing-cf"), cfHomeDir }))
        .rejects.toMatchObject({ code: "REMOTE_COMMAND_FAILED", message: expect.stringContaining("ENOENT") });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wraps CF app, SSH, and lifecycle commands", async () => {
    const cfBin = await writeFakeCf();
    const context = { cfBin, cfHomeDir };
    await expect(cfApp({ region: "ap10", org: "org", space: "dev", app: "demo-app" }, context))
      .resolves.toContain("instances: 1/1");
    await expect(cfSshEnabled({ region: "ap10", org: "org", space: "dev", app: "demo-app" }, context))
      .resolves.toBe(true);
    await expect(cfSshEnabled({ region: "ap10", org: "org", space: "dev", app: "not-enabled-app" }, context))
      .resolves.toBe(false);
    await expect(cfEnableSsh({ region: "ap10", org: "org", space: "dev", app: "demo-app" }, context))
      .resolves.toBeUndefined();
    await expect(cfRestartApp({ region: "ap10", org: "org", space: "dev", app: "demo-app" }, context))
      .resolves.toBeUndefined();
    await expect(cfSshOneShot(
      { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      "printf ok",
      context,
      "web",
      0,
    )).resolves.toMatchObject({ stdout: "remote ok\n" });
  });

  it("spawns persistent SSH shells with argument arrays", async () => {
    const cfBin = await writeFakeCf();
    const child = spawnPersistentSshShell(
      { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      { cfBin, cfHomeDir },
      "web",
      0,
    );
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => {
        resolve();
      });
    });
    child.kill("SIGTERM");
    await closed;
    expect(child.pid).toBeGreaterThan(0);
  });

  it("recognizes common disabled-SSH messages", () => {
    expect(isSshDisabledMessage("SSH support is disabled")).toBe(true);
    expect(isSshDisabledMessage("not authorized")).toBe(true);
    expect(isSshDisabledMessage("all good")).toBe(false);
  });

  it("recognizes common instance-not-found messages", () => {
    expect(isInstanceNotFoundMessage("App instance index 5 is out of range")).toBe(true);
    expect(isInstanceNotFoundMessage("Instance 7 is not found")).toBe(true);
    expect(isInstanceNotFoundMessage("Valid index range is 0..2")).toBe(true);
    expect(isInstanceNotFoundMessage("invalid instance")).toBe(true);
    expect(isInstanceNotFoundMessage("all good")).toBe(false);
  });

  it("maps CF command failures to typed redacted errors", async () => {
    const cfBin = await writeFailingCf();
    await expect(runCfCommand(
      ["auth"],
      {
        cfBin,
        cfHomeDir,
        credentials: { email: "user@example.com", password: "secret" },
        env: { CF_PASSWORD: "secret" },
      },
      { retries: 0 }
    )).rejects.toMatchObject({
      code: "CF_LOGIN_FAILED",
      message: expect.not.stringContaining("secret"),
    });
    await expect(runCfCommand(["app", "missing"], { cfBin, cfHomeDir }, { retries: 0 }))
      .rejects.toMatchObject({ code: "APP_NOT_FOUND" });
    await expect(runCfCommand(["target", "-o", "org"], { cfBin, cfHomeDir }, { retries: 0 }))
      .rejects.toMatchObject({ code: "CF_TARGET_FAILED" });
    await expect(runCfCommand(["api", "https://api.example.test"], { cfBin, cfHomeDir }, { retries: 0 }))
      .rejects.toMatchObject({ code: "CF_LOGIN_FAILED" });
    await expect(runCfCommand(["ssh", "demo-app"], { cfBin, cfHomeDir }, { retries: 0 }))
      .rejects.toMatchObject({ code: "SSH_DISABLED" });
    await expect(runCfCommand(["ssh", "demo-app"], {
      cfBin,
      cfHomeDir,
      credentials: { email: "user@example.com", password: "disabled" },
    }, { retries: 0 })).rejects.toMatchObject({
      code: "SSH_DISABLED",
      message: expect.not.stringContaining("disabled"),
    });
    await expect(runCfCommand(["ssh", "demo-app", "-i", "9"], { cfBin, cfHomeDir }, { retries: 0 }))
      .rejects.toMatchObject({ code: "INSTANCE_NOT_FOUND" });
    await expect(cfSshOneShot(
      { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      "CFX_TEXT='private-needle'",
      { cfBin, cfHomeDir },
      "web",
      0,
      { retries: 0 }
    )).rejects.toMatchObject({
      code: "REMOTE_COMMAND_FAILED",
      message: expect.not.stringContaining("private-needle"),
    });
  });

  it("handles truncation, aborts, timeouts, and spawn errors", async () => {
    const cfBin = await writeFakeCf();
    await expect(runCfCommand(["--version"], { cfBin, cfHomeDir }, { timeoutMs: 0, retries: 0 }))
      .rejects.toMatchObject({ code: "UNSAFE_INPUT" });
    await expect(runCfCommand(["--version"], { cfBin, cfHomeDir }, { timeoutMs: MAX_TIMER_MS + 1, retries: 0 }))
      .rejects.toMatchObject({ code: "UNSAFE_INPUT" });
    await expect(runCfCommand(["--version"], { cfBin, cfHomeDir }, { maxBytes: 0, retries: 0 }))
      .rejects.toMatchObject({ code: "UNSAFE_INPUT" });
    await expect(runCfCommand(["big"], { cfBin, cfHomeDir }, { maxBytes: 4 }))
      .resolves.toMatchObject({ stdout: "0123", truncated: true });
    await expect(runCfCommand(["multibig"], { cfBin, cfHomeDir }, { maxBytes: 4 }))
      .resolves.toMatchObject({ stdout: "0123", truncated: true });
    await expect(runCfCommand(["unicode"], { cfBin, cfHomeDir }, { maxBytes: 4 }))
      .resolves.toMatchObject({ stdout: "éé", truncated: true });

    const controller = new AbortController();
    const aborted = runCfCommand(["hang"], { cfBin, cfHomeDir, signal: controller.signal }, { retries: 0 });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ code: "ABORTED" });

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(runCfCommand(["hang"], { cfBin, cfHomeDir, signal: alreadyAborted.signal }, { retries: 0 }))
      .rejects.toMatchObject({ code: "ABORTED" });

    await expect(runCfCommand(["hang"], { cfBin, cfHomeDir }, { timeoutMs: 5, retries: 0 }))
      .rejects.toMatchObject({ code: "REMOTE_COMMAND_FAILED" });
    await expect(runCfCommand(["--version"], { cfBin: join(cfHomeDir, "missing-bin"), cfHomeDir }, { retries: 0 }))
      .rejects.toMatchObject({ code: "REMOTE_COMMAND_FAILED" });
  });

  it("retries commands automatically for retryable errors", async () => {
    const cfBin = join(cfHomeDir, "flaky-cf.mjs");
    await writeFile(cfBin, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const counterPath = join(process.env.CF_HOME, 'counter.txt');",
      "let attempt = 0;",
      "try { attempt = parseInt(readFileSync(counterPath, 'utf8')); } catch {}",
      "attempt++;",
      "writeFileSync(counterPath, attempt.toString());",
      "if (attempt === 1) { process.stderr.write('timeout error\\n'); process.exit(1); }",
      "if (process.argv[2] === 'app') process.stdout.write('instances: 1/1\\n');",
    ].join("\n"), "utf8");

    const startedAt = Date.now();
    await expect(runCfCommand(["app"], { cfBin, cfHomeDir }, { retries: 1 }))
      .resolves.toMatchObject({ stdout: "instances: 1/1\n" });
    const duration = Date.now() - startedAt;
    expect(duration).toBeGreaterThanOrEqual(1000); // Because of the 1s delay
  });

  it("aborts retry delay immediately if signal is fired", async () => {
    const cfBin = join(cfHomeDir, "flaky-cf2.mjs");
    await writeFile(cfBin, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const counterPath = join(process.env.CF_HOME, 'counter2.txt');",
      "let attempt = 0;",
      "try { attempt = parseInt(readFileSync(counterPath, 'utf8')); } catch {}",
      "attempt++;",
      "writeFileSync(counterPath, attempt.toString());",
      "process.stderr.write('timeout error\\n');",
      "process.exit(1);",
    ].join("\n"), "utf8");

    const controller = new AbortController();
    const startedAt = Date.now();
    const promise = runCfCommand(["app"], { cfBin, cfHomeDir, signal: controller.signal }, { retries: 2 });
    
    // Abort after 200ms, which is during the first 1s delay
    setTimeout(() => { controller.abort(); }, 200);
    
    await expect(promise).rejects.toMatchObject({ code: "ABORTED" });
    const duration = Date.now() - startedAt;
    // Should take ~200ms, not the full 1s delay
    expect(duration).toBeLessThan(900);
  });

  it("describes auth and generic commands without leaking auth arguments", () => {
    expect(internals.describeCfCommand(["auth"])).toBe("cf auth");
    expect(internals.describeCfCommand(["ssh"])).toBe("cf ssh <app> -c [remote script]");
    expect(internals.describeCfCommand(["target", "-o", "org"])).toBe("cf target -o org");
    expect(internals.resolveSpawnCommand({ cfHomeDir })).toEqual({ bin: "cf", argsPrefix: [] });
    expect(internals.resolveSpawnCommand({
      cfHomeDir,
      env: { CF_EXPLORER_CF_BIN: "custom-cf" },
    })).toEqual({ bin: "custom-cf", argsPrefix: [] });
    expect(internals.resolveSpawnCommand({
      cfBin: "/tmp/fake-cf.mjs",
      cfHomeDir,
    })).toEqual({ bin: process.execPath, argsPrefix: ["/tmp/fake-cf.mjs"] });
  });

  async function writeFakeCf(): Promise<string> {
    const path = join(cfHomeDir, "fake-cf.mjs");
    await writeFile(path, [
      "const command = process.argv[2];",
      "if (command === 'api' || command === 'target') process.stdout.write('OK\\n');",
      "else if (command === 'auth') {",
      "  if (!process.env.CF_USERNAME || !process.env.CF_PASSWORD) process.exit(9);",
      "  process.stdout.write('OK\\n');",
      "}",
      "else if (command === 'app') process.stdout.write('instances: 1/1\\n#0 running today\\n');",
      "else if (command === 'ssh-enabled' && process.argv[3] === 'not-enabled-app') process.stdout.write('SSH support is not enabled\\n');",
      "else if (command === 'ssh-enabled') process.stdout.write('SSH support is enabled\\n');",
      "else if (command === 'enable-ssh' || command === 'restart') process.stdout.write('OK\\n');",
      "else if (command === 'ssh' && process.argv.at(-1) === 'sh') setInterval(() => {}, 1000);",
      "else if (command === 'ssh') process.stdout.write('remote ok\\n');",
      "else if (command === 'big') process.stdout.write('0123456789');",
      "else if (command === 'multibig') { process.stdout.write('0123456789'); setTimeout(() => process.stdout.write('0123456789'), 50); }",
      "else if (command === 'unicode') process.stdout.write('ééé');",
      "else if (command === 'hang') setInterval(() => {}, 1000);",
      "else process.exit(2);",
    ].join("\n"), "utf8");
    return path;
  }

  async function writeFailingCf(): Promise<string> {
    const path = join(cfHomeDir, "failing-cf.mjs");
    await writeFile(path, [
      "const command = process.argv[2];",
      "if (command === 'auth') { process.stderr.write(`login failed ${process.env.CF_PASSWORD}\\n`); process.exit(1); }",
      "if (command === 'app') { process.stderr.write('App not found\\n'); process.exit(1); }",
      "if (command === 'target') { process.stderr.write('target failed\\n'); process.exit(1); }",
      "if (command === 'ssh' && process.argv.includes('9')) { process.stderr.write('App instance index 9 is out of range\\n'); process.exit(1); }",
      "if (command === 'ssh' && process.argv.some((arg) => arg.includes('private-needle'))) { process.stderr.write(`remote failed ${process.argv.at(-1)}\\n`); process.exit(1); }",
      "if (command === 'ssh') { process.stderr.write('SSH support is disabled\\n'); process.exit(1); }",
      "process.exit(2);",
    ].join("\n"), "utf8");
    return path;
  }
});
