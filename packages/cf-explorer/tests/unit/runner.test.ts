import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeRemoteScript, withPreparedCfSession } from "../../src/discovery/runner.js";
import { listExplorerSessions, registerExplorerSession } from "../../src/session/storage.js";

const mocks = vi.hoisted(() => ({
  cfSshOneShot: vi.fn<
    (
      target: unknown,
      script: string,
      context: { readonly cfHomeDir: string },
      processName: string,
      instance: number,
      options: unknown,
    ) => Promise<{ readonly stdout: string; readonly durationMs: number; readonly truncated: boolean }>
  >(),
  cfSshEnabled: vi.fn<(target: unknown, context: unknown, options: unknown) => Promise<boolean>>(),
  cfEnableSsh: vi.fn<(target: unknown, context: unknown, options: unknown) => Promise<void>>(),
  cfRestartApp: vi.fn<(target: unknown, context: unknown, options: unknown) => Promise<void>>(),
  prepareCfCliSession: vi.fn<
    (target: unknown, cfHomeDir: string, runtime: unknown) => Promise<{
      readonly context: { readonly cfHomeDir: string };
      readonly target: unknown;
    }>
  >(),
}));

vi.mock("../../src/cf/client.js", () => ({
  cfEnableSsh: mocks.cfEnableSsh,
  cfRestartApp: mocks.cfRestartApp,
  cfSshEnabled: mocks.cfSshEnabled,
  cfSshOneShot: mocks.cfSshOneShot,
  prepareCfCliSession: mocks.prepareCfCliSession,
}));

describe("one-shot remote runner", () => {
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "cf-explorer-runner-"));
    mocks.cfSshOneShot.mockReset();
    mocks.cfSshEnabled.mockReset();
    mocks.cfEnableSsh.mockReset();
    mocks.cfRestartApp.mockReset();
    mocks.cfSshEnabled.mockResolvedValue(true);
    mocks.prepareCfCliSession.mockReset();
    mocks.prepareCfCliSession.mockImplementation(async (target, cfHomeDir) => {
      // Like the real session setup, create the CF home so the cleanup assertions have something to remove.
      await mkdir(cfHomeDir, { recursive: true, mode: 0o700 });
      return { context: { cfHomeDir }, target };
    });
  });

  it("automatically enables SSH and restarts before SSH commands when disabled", async () => {
    mocks.cfSshEnabled.mockResolvedValue(false);
    mocks.cfEnableSsh.mockResolvedValue();
    mocks.cfRestartApp.mockResolvedValue();
    mocks.cfSshOneShot.mockResolvedValue({
      stdout: "ok\n",
      durationMs: 1,
      truncated: false,
    });

    await executeRemoteScript({
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      processName: "web",
      instance: 0,
      script: "printf ok",
      runtime: { homeDir },
    });

    expect(mocks.cfSshEnabled).toHaveBeenCalledOnce();
    expect(mocks.cfEnableSsh).toHaveBeenCalledOnce();
    expect(mocks.cfRestartApp).toHaveBeenCalledOnce();
    expect(mocks.cfSshOneShot).toHaveBeenCalledOnce();
  });

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });

  it("prepares an isolated temporary CF home and removes it after work", async () => {
    let observedCfHome = "";
    const result = await withPreparedCfSession(
      { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      { homeDir },
      async (context) => {
        observedCfHome = context.cfHomeDir;
        expect((await stat(context.cfHomeDir)).isDirectory()).toBe(true);
        return "ok";
      },
    );

    await expect(readdir(join(homeDir, "tmp"))).resolves.toEqual([]);
    expect(result).toBe("ok");
    expect(observedCfHome).toContain(join(homeDir, "tmp"));
  });

  it("executes a generated script through one CF SSH command", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      stdout: "CFX\tROOT\t/workspace/app\n",
      durationMs: 12,
      truncated: false,
    });

    const result = await executeRemoteScript({
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      processName: "web",
      instance: 1,
      script: "printf ok",
      runtime: { homeDir },
      timeoutMs: 5000,
      maxBytes: 1024,
    });

    expect(result.stdout).toContain("/workspace/app");
    expect(mocks.cfSshOneShot).toHaveBeenCalledWith(
      expect.objectContaining({ app: "demo-app" }),
      "printf ok",
      expect.objectContaining({ cfHomeDir: expect.any(String) }),
      "web",
      1,
      { timeoutMs: 5000, maxBytes: 1024 },
    );
  });

  it("omits optional execution limits when callers do not provide them", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      stdout: "ok\n",
      durationMs: 1,
      truncated: false,
    });
    await executeRemoteScript({
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      processName: "web",
      instance: 0,
      script: "printf ok",
      runtime: { homeDir },
    });
    expect(mocks.cfSshOneShot).toHaveBeenLastCalledWith(
      expect.any(Object),
      "printf ok",
      expect.any(Object),
      "web",
      0,
      {},
    );
  });

  it("falls back to runtime timeout/maxBytes when per-call values are absent", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      stdout: "ok\n",
      durationMs: 1,
      truncated: false,
    });
    await executeRemoteScript({
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      processName: "web",
      instance: 0,
      script: "printf ok",
      runtime: { homeDir, timeoutMs: 9000, maxBytes: 4096 },
    });
    expect(mocks.cfSshOneShot).toHaveBeenLastCalledWith(
      expect.any(Object),
      "printf ok",
      expect.any(Object),
      "web",
      0,
      { timeoutMs: 9000, maxBytes: 4096 },
    );
  });

  it("places temporary CF homes under CF_EXPLORER_HOME when no homeDir is given and removes them afterwards", async () => {
    const runtime = { env: { CF_EXPLORER_HOME: homeDir } };
    let observedCfHome = "";

    await withPreparedCfSession(
      { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      runtime,
      async (context) => {
        observedCfHome = context.cfHomeDir;
        expect((await stat(context.cfHomeDir)).isDirectory()).toBe(true);
        return "ok";
      },
    );

    expect(observedCfHome.startsWith(`${join(homeDir, "tmp")}${sep}`)).toBe(true);
    expect(mocks.prepareCfCliSession).toHaveBeenCalledWith(
      expect.objectContaining({ app: "demo-app" }),
      observedCfHome,
      runtime,
    );
    await expect(readdir(join(homeDir, "tmp"))).resolves.toEqual([]);
  });

  it("marks sessions under CF_EXPLORER_HOME stale after automatically enabling SSH", async () => {
    const target = { region: "ap10", org: "org", space: "dev", app: "demo-app" };
    await registerExplorerSession({
      sessionId: "session-before-restart",
      brokerPid: process.pid,
      target,
      process: "web",
      instance: 0,
      homeDir,
      status: "ready",
    });
    mocks.cfSshEnabled.mockResolvedValue(false);
    mocks.cfEnableSsh.mockResolvedValue();
    mocks.cfRestartApp.mockResolvedValue();
    mocks.cfSshOneShot.mockResolvedValue({ stdout: "ok\n", durationMs: 1, truncated: false });

    await executeRemoteScript({
      target,
      processName: "web",
      instance: 0,
      script: "printf ok",
      runtime: { env: { CF_EXPLORER_HOME: homeDir } },
    });

    await expect(listExplorerSessions(homeDir)).resolves.toEqual([
      expect.objectContaining({
        sessionId: "session-before-restart",
        status: "stale",
        message: "Automatic SSH preparation restarted the app.",
      }),
    ]);
  });
});
