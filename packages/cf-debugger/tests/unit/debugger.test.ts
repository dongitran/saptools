import { ChildProcess } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CfExecContext,
  CfSshSignalResult,
  TunnelDiagnostics,
} from "../../src/cf.js";
import type {
  ActiveSession,
  SessionKey,
  SessionStatus,
  StartDebuggerOptions,
} from "../../src/types.js";

const mocks = vi.hoisted(() => ({
  cfAppExists: vi.fn(),
  cfEnableSsh: vi.fn(),
  cfLogin: vi.fn(),
  cfRestartApp: vi.fn(),
  cfSshEnabled: vi.fn(),
  cfSshOneShot: vi.fn(),
  cfTarget: vi.fn(),
  clearSessionStopIntent: vi.fn(),
  formatTunnelDiagnostics: vi.fn(),
  getTunnelDiagnostics: vi.fn(),
  hasSessionStopIntent: vi.fn(),
  inspectSessionStateStopIntent: vi.fn(),
  inspectListeningProcesses: vi.fn(),
  inspectPortOwnership: vi.fn(),
  isPidAlive: vi.fn(),
  isPortFree: vi.fn(),
  isPortListening: vi.fn(),
  isSshDisabledError: vi.fn(),
  isSshPermissionError: vi.fn(),
  probeInspectorReady: vi.fn(),
  probeTunnelReady: vi.fn(),
  readActiveSessions: vi.fn(),
  readAndPruneActiveSessions: vi.fn(),
  readSessionSnapshot: vi.fn(),
  registerNewSession: vi.fn(),
  removeSession: vi.fn(),
  requestSessionStop: vi.fn(),
  resolveApiEndpoint: vi.fn(),
  saptoolsDir: vi.fn(),
  sessionCfHomeDir: vi.fn(),
  spawnSshTunnel: vi.fn(),
  updateSessionPid: vi.fn(),
  updateSessionRemoteNodePid: vi.fn(),
  updateSessionStatus: vi.fn(),
  writeSessionStopIntent: vi.fn(),
}));

vi.mock("../../src/cf.js", () => ({
  cfAppExists: mocks.cfAppExists,
  cfEnableSsh: mocks.cfEnableSsh,
  cfLogin: mocks.cfLogin,
  cfRestartApp: mocks.cfRestartApp,
  cfSshEnabled: mocks.cfSshEnabled,
  cfSshOneShot: mocks.cfSshOneShot,
  cfTarget: mocks.cfTarget,
  formatTunnelDiagnostics: mocks.formatTunnelDiagnostics,
  getTunnelDiagnostics: mocks.getTunnelDiagnostics,
  isSshDisabledError: mocks.isSshDisabledError,
  isSshPermissionError: mocks.isSshPermissionError,
  spawnSshTunnel: mocks.spawnSshTunnel,
}));

vi.mock("../../src/paths.js", () => ({
  CF_DEBUGGER_HOMES_DIRNAME: "cf-debugger-homes-v2",
  CF_DEBUGGER_LOCK_FILENAME: "cf-debugger-state-v2.lock",
  CF_DEBUGGER_STATE_FILENAME: "cf-debugger-state-v2.json",
  isOwnedSessionCfHomeDir: (sessionId: string, candidate: string): boolean =>
    candidate === mocks.sessionCfHomeDir(sessionId),
  saptoolsDir: mocks.saptoolsDir,
  sessionCfHomeDir: mocks.sessionCfHomeDir,
}));

vi.mock("../../src/port.js", () => ({
  inspectListeningProcesses: mocks.inspectListeningProcesses,
  inspectPortOwnership: mocks.inspectPortOwnership,
  isPortFree: mocks.isPortFree,
  isPortListening: mocks.isPortListening,
  probeInspectorReady: mocks.probeInspectorReady,
  probeTunnelReady: mocks.probeTunnelReady,
}));

vi.mock("../../src/regions.js", () => ({
  resolveApiEndpoint: mocks.resolveApiEndpoint,
}));

vi.mock("../../src/state.js", () => ({
  clearSessionStopIntent: mocks.clearSessionStopIntent,
  hasSessionStopIntent: mocks.hasSessionStopIntent,
  inspectSessionStateStopIntent: mocks.inspectSessionStateStopIntent,
  isPidAlive: mocks.isPidAlive,
  isPidOrGroupAlive: (pid: number): boolean => {
    if (mocks.isPidAlive(pid) === true) {
      return true;
    }
    return process.platform !== "win32" && mocks.isPidAlive(-pid) === true;
  },
  isProcessGroupAlive: (pid: number): boolean => {
    return process.platform !== "win32" && mocks.isPidAlive(-pid) === true;
  },
  matchesKey: (session: SessionKey, key: SessionKey): boolean =>
    session.region === key.region &&
    session.org === key.org &&
    session.space === key.space &&
    session.app === key.app &&
    (session.process ?? "web") === (key.process ?? "web") &&
    (session.instance ?? 0) === (key.instance ?? 0) &&
    (key.apiEndpoint === undefined || session.apiEndpoint === key.apiEndpoint) &&
    (key.nodePid === undefined || session.nodePid === key.nodePid),
  readActiveSessions: mocks.readActiveSessions,
  readAndPruneActiveSessions: mocks.readAndPruneActiveSessions,
  readSessionSnapshot: mocks.readSessionSnapshot,
  registerNewSession: mocks.registerNewSession,
  removeSession: mocks.removeSession,
  requestSessionStop: mocks.requestSessionStop,
  sessionKeyString: (key: SessionKey): string =>
    `${key.region}:${key.org}:${key.space}:${key.app}`,
  updateSessionPid: mocks.updateSessionPid,
  updateSessionRemoteNodePid: mocks.updateSessionRemoteNodePid,
  updateSessionStatus: mocks.updateSessionStatus,
  writeSessionStopIntent: mocks.writeSessionStopIntent,
}));

const {
  getSession,
  listSessions,
  startDebugger,
  stopAllDebuggers,
  stopDebugger,
} = await import("../../src/debugger.js");

const key: SessionKey = {
  region: "eu10",
  org: "org-a",
  space: "dev",
  app: "demo-app",
};

function createChild(pid: number): ChildProcess {
  return Object.assign(new ChildProcess(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
}

function createSession(tempDir: string, overrides: Partial<ActiveSession> = {}): ActiveSession {
  const session: ActiveSession = {
    sessionId: "session-a",
    pid: process.pid,
    controllerPid: process.pid,
    hostname: hostname(),
    region: key.region,
    org: key.org,
    space: key.space,
    app: key.app,
    process: "web",
    instance: 0,
    apiEndpoint: "https://api.example.com",
    localPort: 20_123,
    remotePort: 9229,
    cfHomeDir: join(tempDir, "cf-home"),
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "starting",
    ...overrides,
  };
  return session.status === "ready" && session.tunnelPid === undefined
    ? { ...session, tunnelPid: session.pid }
    : session;
}

function withCredentials(options: Partial<StartDebuggerOptions> = {}): StartDebuggerOptions {
  return {
    ...key,
    email: "user@example.com",
    password: "opaque-value",
    ...options,
  };
}

async function withSuccessfulTunnelTermination(
  pid: number,
  action: () => Promise<void>,
): Promise<void> {
  const targetPid = process.platform === "win32" ? pid : -pid;
  let alive = true;
  mocks.isPidAlive.mockImplementation(
    (candidate: number) => (candidate === pid || candidate === targetPid) && alive,
  );
  mocks.inspectPortOwnership.mockImplementation(async (_port: number, expectedPid: number) => {
    return alive && expectedPid === pid
      ? { status: "owned" as const, pids: [pid] }
      : { status: "not-listening" as const, pids: [] };
  });
  const killSpy = vi.spyOn(process, "kill").mockImplementation((candidate, signal) => {
    if (candidate === targetPid && signal === "SIGTERM") {
      alive = false;
    }
    return true;
  });
  try {
    await action();
    expect(killSpy).toHaveBeenCalledWith(targetPid, "SIGTERM");
  } finally {
    killSpy.mockRestore();
  }
}

describe("startDebugger orchestration", () => {
  let tempDir: string;
  let session: ActiveSession;
  let child: ChildProcess;
  let originalEmail: string | undefined;
  let originalPassword: string | undefined;
  let originalRestartEnvironment: string | undefined;

  beforeEach(async () => {
    // clearAllMocks keeps queued *Once values; drain them so one failing test cannot feed the next.
    for (const queued of [
      mocks.cfSshEnabled,
      mocks.cfSshOneShot,
      mocks.clearSessionStopIntent,
      mocks.inspectPortOwnership,
      mocks.isPortFree,
      mocks.isPortListening,
      mocks.removeSession,
      mocks.updateSessionStatus,
    ]) {
      queued.mockReset();
    }
    originalEmail = process.env["SAP_EMAIL"];
    originalPassword = process.env["SAP_PASSWORD"];
    originalRestartEnvironment = process.env["CF_DEBUGGER_ALLOW_RESTART"];
    delete process.env["SAP_EMAIL"];
    delete process.env["SAP_PASSWORD"];
    delete process.env["CF_DEBUGGER_ALLOW_RESTART"];

    tempDir = await mkdtemp(join(tmpdir(), "cf-debugger-orchestration-"));
    mocks.saptoolsDir.mockReturnValue(tempDir);
    session = createSession(tempDir);
    child = createChild(44_001);

    mocks.resolveApiEndpoint.mockReturnValue("https://api.example.com");
    mocks.readActiveSessions.mockResolvedValue([]);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });
    mocks.readSessionSnapshot.mockImplementation(async () => [session]);
    mocks.registerNewSession.mockResolvedValue({ session });
    mocks.cfAppExists.mockResolvedValue(true);
    mocks.cfLogin.mockResolvedValue(undefined);
    mocks.cfTarget.mockResolvedValue(undefined);
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 0,
      stdout: [
        "saptools-inspector-node-pid=4312",
        "saptools-inspector-owner-pid=4312",
        "saptools-inspector-ready",
      ].join("\n"),
      stderr: "",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "enabled" });
    mocks.cfEnableSsh.mockResolvedValue(undefined);
    mocks.cfRestartApp.mockResolvedValue(undefined);
    mocks.isSshDisabledError.mockImplementation((stderr: string) =>
      stderr.toLowerCase().includes("disabled"),
    );
    mocks.isSshPermissionError.mockReturnValue(false);
    mocks.isPortFree.mockResolvedValue(true);
    mocks.spawnSshTunnel.mockReturnValue(child);
    mocks.formatTunnelDiagnostics.mockImplementation(
      (diagnostics: TunnelDiagnostics): string | undefined => {
        const text = diagnostics.stderr.trim() || diagnostics.stdout.trim();
        return text.length === 0 ? undefined : text;
      },
    );
    mocks.getTunnelDiagnostics.mockReturnValue({
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.probeTunnelReady.mockResolvedValue(true);
    mocks.probeInspectorReady.mockResolvedValue({ status: "ready" });
    mocks.inspectListeningProcesses.mockResolvedValue({
      status: "found",
      pids: [44_001],
    });
    mocks.inspectPortOwnership.mockImplementation(
      async (_port: number, expectedPid: number) => {
        if (session.status === "tunneling" && expectedPid === 44_001) {
          return { status: "owned" as const, pids: [44_001] };
        }
        return { status: "not-listening" as const, pids: [] };
      },
    );
    mocks.isPidAlive.mockReturnValue(false);
    mocks.hasSessionStopIntent.mockResolvedValue(false);
    mocks.inspectSessionStateStopIntent.mockResolvedValue("active");
    mocks.clearSessionStopIntent.mockResolvedValue(undefined);
    mocks.writeSessionStopIntent.mockResolvedValue(undefined);
    mocks.updateSessionPid.mockImplementation(async (_sessionId: string, pid: number) => {
      session = { ...session, pid, tunnelPid: pid };
      return session;
    });
    mocks.updateSessionRemoteNodePid.mockImplementation(
      async (_sessionId: string, remoteNodePid: number) => {
        session = { ...session, remoteNodePid };
        return session;
      },
    );
    mocks.updateSessionStatus.mockImplementation(
      async (_sessionId: string, status: SessionStatus, message?: string) => {
        session = message === undefined ? { ...session, status } : { ...session, status, message };
        return session;
      },
    );
    mocks.removeSession.mockResolvedValue(session);
    mocks.requestSessionStop.mockImplementation(async () => ({
      session: session.status === "ready"
        ? session
        : { ...session, stopRequestedAt: "2026-01-01T00:00:01.000Z" },
      previousStatus: session.status,
    }));
    mocks.sessionCfHomeDir.mockImplementation((id: string) =>
      id === session.sessionId ? session.cfHomeDir : join(tempDir, id),
    );
  });

  afterEach(async () => {
    vi.clearAllMocks();
    if (originalEmail === undefined) {
      delete process.env["SAP_EMAIL"];
    } else {
      process.env["SAP_EMAIL"] = originalEmail;
    }
    if (originalPassword === undefined) {
      delete process.env["SAP_PASSWORD"];
    } else {
      process.env["SAP_PASSWORD"] = originalPassword;
    }
    if (originalRestartEnvironment === undefined) {
      delete process.env["CF_DEBUGGER_ALLOW_RESTART"];
    } else {
      process.env["CF_DEBUGGER_ALLOW_RESTART"] = originalRestartEnvironment;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it("fails before session registration when credentials are missing", async () => {
    await expect(startDebugger(key)).rejects.toMatchObject({
      code: "MISSING_CREDENTIALS",
    });
    expect(mocks.registerNewSession).not.toHaveBeenCalled();
  });

  it.each([
    [{ app: "--skip-ssl-validation" }, "app"],
    [{ org: " org-a" }, "org"],
    [{ space: "dev\nother" }, "space"],
  ] as const)("rejects unsafe CF target operand %j before registration", async (override, label) => {
    await expect(startDebugger(withCredentials(override))).rejects.toMatchObject({
      code: "UNSAFE_INPUT",
      message: expect.stringContaining(label),
    });
    expect(mocks.registerNewSession).not.toHaveBeenCalled();
    expect(mocks.cfLogin).not.toHaveBeenCalled();
  });

  it("starts a tunnel, records readiness, and disposes cleanup once", async () => {
    const statuses: SessionStatus[] = [];
    const handle = await startDebugger(
      withCredentials({
        onStatus: (status) => {
          statuses.push(status);
        },
      }),
    );

    expect(mocks.cfLogin).toHaveBeenCalledWith(
      "https://api.example.com",
      "user@example.com",
      "opaque-value",
      expect.objectContaining({ cfHome: session.cfHomeDir }) satisfies Partial<CfExecContext>,
    );
    expect(mocks.cfTarget).toHaveBeenCalledWith(
      "org-a",
      "dev",
      expect.objectContaining({ cfHome: session.cfHomeDir }),
    );
    expect(mocks.cfSshOneShot).toHaveBeenCalledWith(
      "demo-app",
      expect.stringContaining("/proc/[0-9]*"),
      expect.objectContaining({ cfHome: session.cfHomeDir }),
      expect.objectContaining({ process: "web", instance: 0 }),
    );
    expect(mocks.spawnSshTunnel).toHaveBeenCalledWith(
      "demo-app",
      20_123,
      9229,
      expect.objectContaining({ cfHome: session.cfHomeDir }),
      { process: "web", instance: 0 },
    );
    expect(mocks.probeTunnelReady).toHaveBeenCalledWith(
      20_123,
      expect.any(Number),
      expect.any(AbortSignal),
    );
    expect(mocks.inspectPortOwnership).toHaveBeenCalledWith(
      20_123,
      44_001,
      expect.any(AbortSignal),
    );
    expect(mocks.probeInspectorReady).toHaveBeenCalledWith(
      20_123,
      expect.any(Number),
      expect.any(AbortSignal),
    );
    expect(mocks.inspectPortOwnership.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.probeInspectorReady.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(handle.session.status).toBe("ready");
    expect(handle.session.pid).toBe(44_001);
    expect(handle.session.remoteNodePid).toBe(4312);
    expect(statuses).toEqual([
      "starting",
      "logging-in",
      "targeting",
      "signaling",
      "tunneling",
      "ready",
    ]);

    await handle.dispose();
    await handle.dispose();

    expect(mocks.updateSessionStatus).toHaveBeenCalledWith("session-a", "stopping");
    expect(mocks.removeSession).toHaveBeenCalledTimes(1);
  });

  it("restricts an existing per-session CF home to its owner", async () => {
    await mkdir(session.cfHomeDir, { recursive: true });
    await chmod(session.cfHomeDir, 0o755);

    const handle = await startDebugger(withCredentials());

    expect((await stat(session.cfHomeDir)).mode & 0o777).toBe(0o700);
    await handle.dispose();
  });

  it("uses one custom process-instance target and explicit Node PID end to end", async () => {
    const handle = await startDebugger(withCredentials({
      process: "worker",
      instance: 2,
      nodePid: 9876,
    }));

    expect(mocks.registerNewSession).toHaveBeenCalledWith(expect.objectContaining({
      process: "worker",
      instance: 2,
    }));
    expect(mocks.cfSshOneShot).toHaveBeenCalledWith(
      "demo-app",
      expect.stringContaining("requested_node_pid=9876"),
      expect.objectContaining({ cfHome: session.cfHomeDir }),
      expect.objectContaining({ process: "worker", instance: 2 }),
    );
    expect(mocks.spawnSshTunnel).toHaveBeenCalledWith(
      "demo-app",
      20_123,
      9229,
      expect.objectContaining({ cfHome: session.cfHomeDir }),
      { process: "worker", instance: 2 },
    );
    expect(handle.session.remoteNodePid).toBe(4312);

    await handle.dispose();
  });

  it("rejects duplicate sessions before calling CF", async () => {
    const statuses: SessionStatus[] = [];
    mocks.registerNewSession.mockResolvedValue({ session, existing: session });

    await expect(startDebugger(withCredentials({
      onStatus: (status) => {
        statuses.push(status);
      },
    }))).rejects.toMatchObject({
      code: "SESSION_ALREADY_RUNNING",
    });
    expect(mocks.cfLogin).not.toHaveBeenCalled();
    expect(statuses).toEqual(["starting", "error"]);
  });

  it("enables SSH, restarts, and retries the signal when the first signal is rejected", async () => {
    mocks.cfSshOneShot
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: "SSH support is disabled",
        outputTruncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: [
          "saptools-inspector-node-pid=4312",
          "saptools-inspector-owner-pid=4312",
          "saptools-inspector-ready",
        ].join("\n"),
        stderr: "",
        outputTruncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    mocks.cfSshEnabled
      .mockResolvedValueOnce({ state: "disabled", disabledScope: "app" })
      .mockResolvedValueOnce({ state: "enabled" });
    const statuses: SessionStatus[] = [];
    const warning = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    try {
      const handle = await startDebugger(
        withCredentials({
          allowSshEnableRestart: true,
          onStatus: (status) => {
            statuses.push(status);
          },
        }),
      );

      expect(handle.session.status).toBe("ready");
      expect(mocks.cfEnableSsh).toHaveBeenCalledWith(
        "demo-app",
        expect.objectContaining({ cfHome: session.cfHomeDir }),
      );
      expect(mocks.cfRestartApp).toHaveBeenCalledWith(
        "demo-app",
        expect.objectContaining({ cfHome: session.cfHomeDir }),
      );
      expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(2);
      expect(mocks.cfEnableSsh.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.cfRestartApp.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
      );
      expect(mocks.cfSshOneShot).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(
        "Restarting app demo-app in org-a/dev",
      ));
      expect(statuses).toEqual([
        "starting",
        "logging-in",
        "targeting",
        "signaling",
        "ssh-enabling",
        "ssh-restarting",
        "signaling",
        "tunneling",
        "ready",
      ]);

      await handle.dispose();
    } finally {
      warning.mockRestore();
    }
  });

  it("refuses SSH mutation and restart by default", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "SSH_NOT_ENABLED",
      message: expect.stringContaining("--allow-ssh-enable-restart"),
    });

    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    expect(mocks.cfSshOneShot).toHaveBeenCalledTimes(1);
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });

  it("honors the restart environment veto for the programmatic API", async () => {
    process.env["CF_DEBUGGER_ALLOW_RESTART"] = "0";
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({
      code: "SSH_NOT_ENABLED",
      message: expect.not.stringContaining("Re-run with --allow-ssh-enable-restart"),
    });

    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("does not let the restart environment opt in for a programmatic caller", async () => {
    process.env["CF_DEBUGGER_ALLOW_RESTART"] = "1";
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "SSH_NOT_ENABLED",
    });

    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("reports a legacy SSH-disabled message as a permission problem when SSH is reported enabled", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "enabled" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({
      code: "SSH_PERMISSION_DENIED",
      message: expect.stringMatching(
        /reports SSH as enabled.*restart the app if SSH was enabled after it last started/,
      ),
    });

    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("does not restart when app SSH state cannot be verified", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "unknown" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({ code: "SSH_STATE_UNKNOWN" });

    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("does not restart when app SSH enablement cannot be confirmed", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled
      .mockResolvedValueOnce({ state: "disabled", disabledScope: "app" })
      .mockResolvedValueOnce({ state: "unknown" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({ code: "SSH_STATE_UNKNOWN" });

    expect(mocks.cfEnableSsh).toHaveBeenCalledTimes(1);
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("reports SSH permission denial when SSH is enabled for the app, space, and platform", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "not authorized",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.isSshDisabledError.mockReturnValue(false);
    mocks.isSshPermissionError.mockReturnValue(true);

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({
      code: "SSH_PERMISSION_DENIED",
      message: expect.stringContaining("Space Developer role"),
    });

    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("does not restart after a successful signal even if stderr mentions disabled SSH", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 0,
      stdout: [
        "saptools-inspector-node-pid=4312",
        "saptools-inspector-owner-pid=4312",
        "saptools-inspector-ready",
      ].join("\n"),
      stderr: "stale warning: SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    const handle = await startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }));

    expect(mocks.cfSshEnabled).not.toHaveBeenCalled();
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    await handle.dispose();
  });

  it("classifies a diagnostic that is both disabled and unauthorized by the probed SSH state", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "not authorized: SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.isSshPermissionError.mockReturnValue(true);

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({ code: "SSH_PERMISSION_DENIED" });

    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  describe("when CF CLI v7+ reports disabled SSH as an authorization failure", () => {
    const authorizationError =
      "Error opening SSH connection: You are not authorized to perform the requested action.";

    function failedSignal(): CfSshSignalResult {
      return {
        exitCode: 1,
        stdout: "",
        stderr: authorizationError,
        outputTruncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    }

    beforeEach(() => {
      mocks.cfSshOneShot.mockResolvedValue(failedSignal());
      mocks.isSshPermissionError.mockImplementation((stderr: string) =>
        stderr.toLowerCase().includes("not authorized"),
      );
    });

    it("reports app-level disabled SSH instead of a permission problem", async () => {
      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

      await expect(startDebugger(withCredentials())).rejects.toMatchObject({
        code: "SSH_NOT_ENABLED",
        message: expect.stringContaining("--allow-ssh-enable-restart"),
        stderr: authorizationError,
      });

      expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
      expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
      expect(mocks.cfRestartApp).not.toHaveBeenCalled();
      expect(mocks.cfSshOneShot).toHaveBeenCalledTimes(1);
      expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
    });

    it("enables SSH and restarts once when permitted and the app flag is proven disabled", async () => {
      mocks.cfSshOneShot
        .mockResolvedValueOnce(failedSignal())
        .mockResolvedValueOnce({
          exitCode: 0,
          stdout: [
            "saptools-inspector-node-pid=4312",
            "saptools-inspector-owner-pid=4312",
            "saptools-inspector-ready",
          ].join("\n"),
          stderr: "",
          outputTruncated: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      mocks.cfSshEnabled
        .mockResolvedValueOnce({ state: "disabled", disabledScope: "app" })
        .mockResolvedValueOnce({ state: "enabled" });
      const statuses: SessionStatus[] = [];
      const warning = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      try {
        const handle = await startDebugger(withCredentials({
          allowSshEnableRestart: true,
          onStatus: (status) => {
            statuses.push(status);
          },
        }));

        expect(handle.session.status).toBe("ready");
        expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(2);
        expect(mocks.cfEnableSsh).toHaveBeenCalledTimes(1);
        expect(mocks.cfRestartApp).toHaveBeenCalledTimes(1);
        expect(mocks.cfSshOneShot).toHaveBeenCalledTimes(2);
        expect(statuses).toEqual([
          "starting",
          "logging-in",
          "targeting",
          "signaling",
          "ssh-enabling",
          "ssh-restarting",
          "signaling",
          "tunneling",
          "ready",
        ]);
        await handle.dispose();
      } finally {
        warning.mockRestore();
      }
    });

    it.each([
      ["space", "cf allow-space-ssh dev"],
      ["global", "whole Cloud Foundry platform"],
    ] as const)(
      "refuses a %s SSH policy without mutating the app even when restart is permitted",
      async (disabledScope, guidance) => {
        mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope });

        await expect(startDebugger(withCredentials({
          allowSshEnableRestart: true,
        }))).rejects.toMatchObject({
          code: "SSH_POLICY_DISABLED",
          message: expect.stringContaining(guidance),
        });

        expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
        expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
        expect(mocks.cfRestartApp).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["space", "cf allow-space-ssh dev"],
      ["global", "whole Cloud Foundry platform"],
    ] as const)("reports a %s SSH policy without the restart flag", async (disabledScope, guidance) => {
      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope });

      await expect(startDebugger(withCredentials())).rejects.toMatchObject({
        code: "SSH_POLICY_DISABLED",
        message: expect.stringContaining(guidance),
      });

      expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
      expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "fails closed when the probe cannot name the disabling layer (restart permitted: %s)",
      async (allowSshEnableRestart) => {
        mocks.cfSshEnabled.mockResolvedValue({ state: "disabled" });

        await expect(startDebugger(withCredentials({ allowSshEnableRestart }))).rejects.toMatchObject({
          code: "SSH_STATE_UNKNOWN",
          message: expect.stringContaining("cf space-ssh-allowed dev"),
        });

        expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
        expect(mocks.cfRestartApp).not.toHaveBeenCalled();
      },
    );

    it("names the debugged target and API endpoint in every copy-paste remediation command", async () => {
      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

      await expect(startDebugger(withCredentials())).rejects.toMatchObject({
        code: "SSH_NOT_ENABLED",
        message: expect.stringContaining(
          "`cf login -a https://api.example.com -o org-a -s dev && cf enable-ssh demo-app && " +
            "cf restart demo-app`",
        ),
      });

      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled" });
      await expect(startDebugger(withCredentials())).rejects.toMatchObject({
        code: "SSH_STATE_UNKNOWN",
        message: expect.stringMatching(new RegExp(
          "`cf login -a https://api\\.example\\.com -o org-a -s dev && cf space-ssh-allowed dev`.*" +
            "`cf login -a https://api\\.example\\.com -o org-a -s dev && cf enable-ssh demo-app && " +
            "cf restart demo-app`",
        )),
      });

      mocks.cfSshEnabled.mockResolvedValue({ state: "enabled" });
      await expect(startDebugger(withCredentials())).rejects.toMatchObject({
        code: "SSH_PERMISSION_DENIED",
        message: expect.stringContaining(
          "`cf login -a https://api.example.com -o org-a -s dev && cf space-ssh-allowed dev`",
        ),
      });
    });

    it("shell-quotes names that need it in copy-paste remediation commands", async () => {
      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

      await expect(startDebugger(withCredentials({ app: "demo app" }))).rejects.toMatchObject({
        code: "SSH_NOT_ENABLED",
        message: expect.stringContaining("cf enable-ssh 'demo app' && cf restart 'demo app'`"),
      });

      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "space" });
      await expect(startDebugger(withCredentials({ space: "team space" }))).rejects.toMatchObject({
        code: "SSH_POLICY_DISABLED",
        message: expect.stringContaining(
          "`cf login -a https://api.example.com -o org-a -s 'team space' && cf allow-space-ssh 'team space'`",
        ),
      });
    });

    it("points at the role, the space policy, and a missing restart when SSH is reported enabled", async () => {
      mocks.cfSshEnabled.mockResolvedValue({ state: "enabled" });

      await expect(startDebugger(withCredentials())).rejects.toMatchObject({
        code: "SSH_PERMISSION_DENIED",
        message: expect.stringMatching(
          /Space Developer role in org-a\/dev.*cf space-ssh-allowed dev.*restart the app if SSH was enabled after it last started/,
        ),
      });
    });

    it("fails closed as a permission denial when the SSH state cannot be verified", async () => {
      mocks.cfSshEnabled.mockResolvedValue({
        state: "unknown",
        detail: "cf ssh-enabled demo-app failed: request timed out",
      });

      await expect(startDebugger(withCredentials({
        allowSshEnableRestart: true,
      }))).rejects.toMatchObject({
        code: "SSH_PERMISSION_DENIED",
        message: expect.stringContaining(
          "could not be verified with `cf ssh-enabled` (cf ssh-enabled demo-app failed: request timed out)",
        ),
      });

      expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
      expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    });

    it("honors the restart environment veto on the app-level disabled path", async () => {
      process.env["CF_DEBUGGER_ALLOW_RESTART"] = "0";
      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

      await expect(startDebugger(withCredentials({
        allowSshEnableRestart: true,
      }))).rejects.toMatchObject({
        code: "SSH_NOT_ENABLED",
        message: expect.stringContaining("CF_DEBUGGER_ALLOW_RESTART=0 forbids automatic enablement"),
      });

      expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
      expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    });

    it("refuses to restart while targeting an explicit remote Node PID", async () => {
      mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

      await expect(startDebugger(withCredentials({
        allowSshEnableRestart: true,
        nodePid: 9876,
      }))).rejects.toMatchObject({ code: "NODE_PID_RESTART_UNSAFE" });

      expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
      expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    });
  });

  it("does not mutate the app when a legacy CLI cannot name the layer that disables SSH", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "disabled" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({ code: "SSH_STATE_UNKNOWN" });

    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("does not mutate the app when a legacy disabled diagnostic hits a space SSH policy", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "space" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({
      code: "SSH_POLICY_DISABLED",
      message: expect.stringContaining("cf allow-space-ssh dev"),
    });

    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("does not restart after enable-ssh when the confirming probe still reports disabled", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled
      .mockResolvedValueOnce({ state: "disabled", disabledScope: "app" })
      .mockResolvedValueOnce({ state: "disabled", disabledScope: "space" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
    }))).rejects.toMatchObject({
      code: "SSH_STATE_UNKNOWN",
      message: expect.stringContaining("SSH flag may now be on"),
    });

    expect(mocks.cfEnableSsh).toHaveBeenCalledTimes(1);
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
  });

  it("honors an explicit false SSH mutation option", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: false,
      nodePid: 9876,
    }))).rejects.toMatchObject({
      code: "SSH_NOT_ENABLED",
      message: expect.stringContaining("select the new Node PID"),
    });

    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    expect(mocks.cfSshOneShot).toHaveBeenCalledTimes(1);
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });

  it("refuses to restart the app while targeting an explicit remote Node PID", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "SSH support is disabled",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    mocks.cfSshEnabled.mockResolvedValue({ state: "disabled", disabledScope: "app" });

    await expect(startDebugger(withCredentials({
      allowSshEnableRestart: true,
      nodePid: 9876,
    }))).rejects.toMatchObject({
      code: "NODE_PID_RESTART_UNSAFE",
      message: expect.stringContaining("cf enable-ssh demo-app && cf restart demo-app"),
    });

    expect(mocks.cfSshOneShot).toHaveBeenCalledTimes(1);
    expect(mocks.cfSshEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.cfEnableSsh).not.toHaveBeenCalled();
    expect(mocks.cfRestartApp).not.toHaveBeenCalled();
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
  });

  it("aborts before opening a tunnel when a stop claim wins a status transition", async () => {
    mocks.updateSessionStatus.mockImplementation(
      async (_sessionId: string, status: SessionStatus, message?: string) => {
        session = message === undefined ? { ...session, status } : { ...session, status, message };
        return status === "tunneling" ? { ...session, status: "stopping" } : session;
      },
    );

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({ code: "ABORTED" });

    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
  });

  it("kills a spawned tunnel when the PID update observes a stop claim", async () => {
    mocks.updateSessionPid.mockResolvedValue({
      ...session,
      pid: 44_001,
      tunnelPid: 44_001,
      stopRequestedAt: "2026-01-01T00:00:01.000Z",
    });

    await withSuccessfulTunnelTermination(44_001, async (): Promise<void> => {
      await expect(startDebugger(withCredentials())).rejects.toMatchObject({ code: "ABORTED" });
    });
  });

  it("fails closed when ownership state disappears during the ready transition", async () => {
    mocks.updateSessionStatus.mockImplementation(
      async (_sessionId: string, status: SessionStatus, message?: string) => {
        session = message === undefined ? { ...session, status } : { ...session, status, message };
        return status === "ready" ? undefined : session;
      },
    );

    await withSuccessfulTunnelTermination(44_001, async (): Promise<void> => {
      await expect(startDebugger(withCredentials())).rejects.toMatchObject({
        code: "SESSION_STATE_LOST",
      });
      expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
    });
  });

  it("does not report ready when the tunnel exits during the ready transition", async () => {
    mocks.updateSessionStatus.mockImplementation(
      async (_sessionId: string, status: SessionStatus, message?: string) => {
        session = message === undefined ? { ...session, status } : { ...session, status, message };
        if (status === "ready") {
          Object.assign(child, { exitCode: 0 });
        }
        return session;
      },
    );
    const statuses: SessionStatus[] = [];

    await expect(startDebugger(withCredentials({
      onStatus: (status): void => {
        statuses.push(status);
      },
    }))).rejects.toMatchObject({ code: "TUNNEL_NOT_READY" });

    expect(statuses).not.toContain("ready");
    expect(statuses.at(-1)).toBe("error");
    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
  });

  it("always finalizes the tunnel and CF home when recording the stopping status fails", async () => {
    const handle = await startDebugger(withCredentials());
    const statusError = new Error("state lock unavailable");
    mocks.updateSessionStatus.mockRejectedValueOnce(statusError);

    await expect(access(session.cfHomeDir)).resolves.toBeUndefined();
    await expect(handle.dispose()).rejects.toBe(statusError);

    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
    await expect(access(session.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("always finalizes when a status observer throws while disposal starts", async () => {
    const observerError = new Error("status observer failed");
    const handle = await startDebugger(withCredentials({
      onStatus: (status) => {
        if (status === "stopping") {
          throw observerError;
        }
      },
    }));

    await expect(handle.dispose()).resolves.toBeUndefined();

    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
    await expect(access(session.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans up after confirmed termination when port ownership cannot be rechecked", async () => {
    const handle = await startDebugger(withCredentials());
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "unverified",
      pids: [],
      reason: "lsof is unavailable",
    });

    await expect(handle.dispose()).resolves.toBeUndefined();

    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
    await expect(access(session.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries disposal after transient state removal failure", async () => {
    const handle = await startDebugger(withCredentials());
    const stateError = new Error("state removal failed");
    mocks.removeSession.mockRejectedValueOnce(stateError).mockResolvedValue(session);

    await expect(handle.dispose()).rejects.toBe(stateError);
    await expect(handle.dispose()).resolves.toBeUndefined();

    expect(mocks.removeSession).toHaveBeenCalledTimes(2);
    await expect(access(session.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.runIf(process.platform !== "win32")(
    "maps tunnel signal death to 128 plus the signal number and leaves error terminal",
    async () => {
      const statuses: SessionStatus[] = [];
      const handle = await startDebugger(withCredentials({
        onStatus: (status) => {
          statuses.push(status);
        },
      }));
      Object.assign(child, { signalCode: "SIGKILL" });
      child.emit("close", null, "SIGKILL");

      await expect(handle.waitForExit()).resolves.toBe(137);
      expect(statuses.at(-1)).toBe("error");
      expect(statuses).not.toContain("stopped");

      await handle.dispose();
      expect(statuses.at(-1)).toBe("error");
      expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
    },
  );

  it("treats a verified external stop intent as a clean tunnel exit", async () => {
    const handle = await startDebugger(withCredentials());
    mocks.hasSessionStopIntent.mockResolvedValue(true);
    mocks.inspectSessionStateStopIntent.mockResolvedValue("requested");
    Object.assign(child, { signalCode: "SIGTERM" });
    child.emit("close", null, "SIGTERM");

    await expect(handle.waitForExit()).resolves.toBe(0);
    expect(mocks.clearSessionStopIntent).toHaveBeenCalledWith(session.sessionId);
    await handle.dispose();
  });

  it("does not let a stale sidecar override active session state", async () => {
    const handle = await startDebugger(withCredentials());
    mocks.hasSessionStopIntent.mockResolvedValue(true);
    mocks.inspectSessionStateStopIntent.mockResolvedValue("active");
    Object.assign(child, { signalCode: "SIGTERM" });
    child.emit("close", null, "SIGTERM");

    await expect(handle.waitForExit()).resolves.toBe(143);
    await expect(handle.dispose()).resolves.toBeUndefined();
  });

  it("accepts a preserved stop intent after external stop removed the state record", async () => {
    const handle = await startDebugger(withCredentials());
    mocks.hasSessionStopIntent.mockResolvedValue(true);
    mocks.inspectSessionStateStopIntent.mockResolvedValue("missing");
    Object.assign(child, { signalCode: "SIGTERM" });
    child.emit("close", null, "SIGTERM");

    await expect(handle.waitForExit()).resolves.toBe(0);
    expect(mocks.clearSessionStopIntent).toHaveBeenCalledWith(session.sessionId);
    await expect(handle.dispose()).resolves.toBeUndefined();
  });

  it("uses the state stop claim when the sidecar intent cannot be inspected", async () => {
    const handle = await startDebugger(withCredentials());
    mocks.hasSessionStopIntent.mockRejectedValue(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    mocks.inspectSessionStateStopIntent.mockResolvedValue("requested");
    Object.assign(child, { signalCode: "SIGTERM" });
    child.emit("close", null, "SIGTERM");

    await expect(handle.waitForExit()).resolves.toBe(0);
    await expect(handle.dispose()).resolves.toBeUndefined();
  });

  it("does not treat a missing state record as permission to hide a tunnel crash", async () => {
    const statuses: SessionStatus[] = [];
    const handle = await startDebugger(withCredentials({
      onStatus: (status) => {
        statuses.push(status);
      },
    }));
    mocks.hasSessionStopIntent.mockResolvedValue(false);
    mocks.inspectSessionStateStopIntent.mockResolvedValue("missing");
    Object.assign(child, { signalCode: "SIGTERM" });
    child.emit("close", null, "SIGTERM");

    await expect(handle.waitForExit()).resolves.toBe(143);
    expect(statuses).toContain("error");
    await expect(handle.dispose()).resolves.toBeUndefined();
  });

  it("maps an unknown child signal to a stable failure code", async () => {
    const handle = await startDebugger(withCredentials());
    child.emit("close", null, "SIGUNKNOWN");

    await expect(handle.waitForExit()).resolves.toBe(1);
    await expect(handle.dispose()).resolves.toBeUndefined();
  });

  it("treats an unexpected zero-code tunnel close as a failure", async () => {
    const handle = await startDebugger(withCredentials());
    Object.assign(child, { exitCode: 0 });
    child.emit("close", 0, null);

    await expect(handle.waitForExit()).resolves.toBe(1);
    await expect(handle.dispose()).resolves.toBeUndefined();
  });

  it("keeps error as the terminal startup status after cleanup", async () => {
    const statuses: SessionStatus[] = [];
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "remote signal failed",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.isSshDisabledError.mockReturnValue(false);

    await expect(startDebugger(withCredentials({
      onStatus: (status) => {
        statuses.push(status);
      },
    }))).rejects.toMatchObject({ code: "USR1_SIGNAL_FAILED" });

    expect(statuses.at(-1)).toBe("error");
    expect(statuses).not.toContain("stopped");
  });

  it("does not let a throwing status observer bypass failed-startup cleanup", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "remote signal failed",
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    mocks.isSshDisabledError.mockReturnValue(false);

    await expect(startDebugger(withCredentials({
      onStatus: (status) => {
        if (status === "error") {
          throw new Error("observer failed");
        }
      },
    }))).rejects.toMatchObject({ code: "USR1_SIGNAL_FAILED" });

    expect(mocks.removeSession).toHaveBeenCalled();
    await expect(access(session.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("bounds a hanging login by the overall startup deadline", async () => {
    mocks.cfLogin.mockImplementation(
      async (
        _apiEndpoint: string,
        _email: string,
        _password: string,
        context: CfExecContext,
      ): Promise<void> => {
        await new Promise<void>((_resolve, reject) => {
          context.signal?.addEventListener("abort", () => {
            const reason = context.signal?.reason;
            reject(reason instanceof Error ? reason : new Error("startup aborted"));
          }, { once: true });
        });
      },
    );
    const startedAt = Date.now();

    await expect(startDebugger(withCredentials({
      startupTimeoutMs: 20,
    }))).rejects.toMatchObject({
      code: "STARTUP_TIMEOUT",
      message: expect.stringContaining("deadline during startup"),
    });

    expect(Date.now() - startedAt).toBeLessThan(250);
    expect(mocks.cfTarget).not.toHaveBeenCalled();
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });

  it("interrupts the post-signal wait as soon as the caller aborts", async () => {
    const controller = new AbortController();
    mocks.cfSshOneShot.mockImplementation(async () => {
      controller.abort();
      return {
        exitCode: 0,
        stdout: [
          "saptools-inspector-node-pid=4312",
          "saptools-inspector-owner-pid=4312",
          "saptools-inspector-ready",
        ].join("\n"),
        stderr: "",
        outputTruncated: false,
      };
    });
    const startedAt = Date.now();

    await expect(startDebugger(withCredentials({ signal: controller.signal }))).rejects.toMatchObject({
      code: "ABORTED",
    });

    expect(Date.now() - startedAt).toBeLessThan(150);
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });

  it("cleans up and reports USR1 failures", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "no node process",
      outputTruncated: false,
    });
    mocks.isSshDisabledError.mockReturnValue(false);

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "USR1_SIGNAL_FAILED",
    });
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
    expect(mocks.removeSession).toHaveBeenCalledWith("session-a");
  });

  it("fails closed on ambiguous remote Node processes before opening a tunnel", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 0,
      stdout: "saptools-inspector-node-ambiguous=11,22\n",
      stderr: "",
      outputTruncated: false,
    });

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "NODE_PROCESS_AMBIGUOUS",
    });
    expect(mocks.updateSessionRemoteNodePid).not.toHaveBeenCalled();
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
    expect(mocks.removeSession).toHaveBeenCalledWith("session-a");
  });

  it("reports a timed-out SIGUSR1 command with its five-minute limit", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOutAfterMs: 300_000,
      outputTruncated: false,
    });
    mocks.isSshDisabledError.mockReturnValue(false);

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "USR1_SIGNAL_FAILED",
      message: expect.stringContaining("timed out after 300s"),
    });
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });

  it("reports the signal that terminated the SIGUSR1 command", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      outputTruncated: false,
    });
    mocks.isSshDisabledError.mockReturnValue(false);

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "USR1_SIGNAL_FAILED",
      message: expect.stringContaining("terminated by signal SIGTERM"),
    });
  });

  it("cleans up when the tunnel never becomes ready", async () => {
    mocks.probeTunnelReady.mockResolvedValue(false);

    await withSuccessfulTunnelTermination(44_001, async (): Promise<void> => {
      await expect(
        startDebugger(withCredentials({ tunnelReadyTimeoutMs: 1 })),
      ).rejects.toMatchObject({
        code: "TUNNEL_NOT_READY",
      });
      expect(mocks.spawnSshTunnel).toHaveBeenCalled();
      expect(mocks.removeSession).toHaveBeenCalledWith("session-a");
    });
  });

  it("rejects a bound owned forwarder when no attachable inspector answers", async () => {
    mocks.probeInspectorReady.mockResolvedValue({ status: "unreachable" });
    mocks.getTunnelDiagnostics.mockReturnValue({
      stdout: "",
      stderr: "remote connect failed",
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    await withSuccessfulTunnelTermination(44_001, async (): Promise<void> => {
      await expect(
        startDebugger(withCredentials({ tunnelReadyTimeoutMs: 25 })),
      ).rejects.toMatchObject({
        code: "INSPECTOR_UNREACHABLE",
        message: expect.stringContaining("remote port 9229"),
        stderr: "remote connect failed",
      });
    });

    expect(mocks.probeTunnelReady).toHaveBeenCalled();
    expect(mocks.inspectPortOwnership).toHaveBeenCalledWith(
      20_123,
      44_001,
      expect.any(AbortSignal),
    );
    expect(mocks.probeInspectorReady).toHaveBeenCalled();
  });

  it("rechecks local ownership after the inspector HTTP response", async () => {
    mocks.inspectPortOwnership
      .mockResolvedValueOnce({ status: "owned", pids: [44_001] })
      .mockResolvedValueOnce({ status: "not-owned", pids: [77_001] })
      .mockResolvedValue({ status: "not-listening", pids: [] });

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "TUNNEL_OWNER_MISMATCH",
      message: expect.stringContaining("77001"),
    });

    expect(mocks.probeInspectorReady).toHaveBeenCalled();
    expect(mocks.inspectPortOwnership).toHaveBeenCalledTimes(3);
  });

  it("accepts valid inspector markers when only stderr capture was truncated", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 0,
      stdout: [
        "saptools-inspector-node-pid=4312",
        "saptools-inspector-owner-pid=4312",
        "saptools-inspector-ready",
      ].join("\n"),
      stderr: "diagnostic tail",
      outputTruncated: true,
      stdoutTruncated: false,
      stderrTruncated: true,
    });

    const handle = await startDebugger(withCredentials());

    expect(handle.session.remoteNodePid).toBe(4312);
    await handle.dispose();
  });

  it("fails closed when inspector marker stdout was truncated", async () => {
    mocks.cfSshOneShot.mockResolvedValue({
      exitCode: 0,
      stdout: "saptools-inspector-node-pid=4312\n",
      stderr: "",
      outputTruncated: true,
      stdoutTruncated: true,
      stderrTruncated: false,
    });

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "INSPECTOR_OUTPUT_TOO_LARGE",
    });
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });

  it("retains ownership evidence when startup cleanup cannot terminate the tunnel", async () => {
    let resolveProbe: ((ready: boolean) => void) | undefined;
    mocks.probeTunnelReady.mockImplementation(async () => await new Promise<boolean>((resolve) => {
      resolveProbe = resolve;
    }));
    mocks.isPidAlive.mockReturnValue(true);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const starting = startDebugger(withCredentials());
    await vi.waitFor(() => {
      expect(mocks.probeTunnelReady).toHaveBeenCalled();
    });
    vi.useFakeTimers();
    const rejection = expect(starting).rejects.toBeInstanceOf(AggregateError);

    try {
      if (resolveProbe === undefined) {
        throw new Error("Tunnel readiness probe was not captured");
      }
      resolveProbe(false);
      await vi.runAllTimersAsync();
      await rejection;
      expect(mocks.removeSession).not.toHaveBeenCalled();
      await expect(access(session.cfHomeDir)).resolves.toBeUndefined();
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.runIf(process.platform !== "win32")(
    "retains ownership evidence while a tunnel process-group descendant remains alive",
    async () => {
      let resolveProbe: ((ready: boolean) => void) | undefined;
      mocks.probeTunnelReady.mockImplementation(async () => await new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      }));
      mocks.isPidAlive.mockImplementation((pid: number) => pid === -44_001);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      const starting = startDebugger(withCredentials());
      await vi.waitFor(() => {
        expect(mocks.probeTunnelReady).toHaveBeenCalled();
      });
      vi.useFakeTimers();
      const rejection = expect(starting).rejects.toBeInstanceOf(AggregateError);

      try {
        if (resolveProbe === undefined) {
          throw new Error("Tunnel readiness probe was not captured");
        }
        resolveProbe(false);
        await vi.runAllTimersAsync();
        await rejection;
        expect(mocks.removeSession).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "terminates a surviving tunnel process group after its leader closes",
    async () => {
      let groupAlive = true;
      mocks.probeTunnelReady.mockImplementation(async () => {
        child.emit("close", 1);
        return false;
      });
      mocks.isPidAlive.mockImplementation((pid: number) => pid === -44_001 && groupAlive);
      mocks.inspectPortOwnership.mockImplementation(async () => {
        return groupAlive
          ? { status: "owned" as const, pids: [44_001] }
          : { status: "not-listening" as const, pids: [] };
      });
      mocks.isPortListening.mockImplementation(async () => groupAlive);
      const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === -44_001 && signal === "SIGTERM") {
          groupAlive = false;
        }
        return true;
      });

      try {
        await expect(startDebugger(withCredentials())).rejects.toMatchObject({
          code: "TUNNEL_NOT_READY",
        });
        expect(killSpy).toHaveBeenCalledWith(-44_001, "SIGTERM");
        expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
      } finally {
        killSpy.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "retains evidence instead of signalling a closed child or its reused PID",
    async () => {
      let resolveProbe: ((ready: boolean) => void) | undefined;
      let groupChecks = 0;
      mocks.probeTunnelReady.mockImplementation(async () => await new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      }));
      mocks.isPidAlive.mockImplementation((pid: number) => {
        if (pid === -44_001) {
          groupChecks += 1;
          return groupChecks === 1;
        }
        return pid === 44_001;
      });
      mocks.inspectPortOwnership.mockImplementation(async () => {
        return groupChecks <= 1
          ? { status: "owned" as const, pids: [44_001] }
          : { status: "not-listening" as const, pids: [] };
      });
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      const starting = startDebugger(withCredentials());
      await vi.waitFor(() => {
        expect(mocks.probeTunnelReady).toHaveBeenCalled();
      });
      Object.assign(child, { exitCode: 0 });
      child.emit("close", 0);
      vi.useFakeTimers();
      const failure = starting.catch((error: unknown): unknown => error);

      try {
        if (resolveProbe === undefined) {
          throw new Error("Tunnel readiness probe was not captured");
        }
        resolveProbe(false);
        await vi.runAllTimersAsync();
        expect(await failure).toMatchObject({
          name: "CleanupFailureError",
          errors: expect.arrayContaining([
            expect.objectContaining({ code: "TUNNEL_NOT_READY" }),
            expect.objectContaining({ code: "TUNNEL_TERMINATION_FAILED" }),
          ]),
        });
        expect(killSpy).not.toHaveBeenCalledWith(-44_001, "SIGTERM");
        expect(killSpy).not.toHaveBeenCalledWith(44_001, "SIGTERM");
        expect(killSpy).not.toHaveBeenCalledWith(44_001, "SIGKILL");
        expect(mocks.removeSession).not.toHaveBeenCalled();
        await expect(access(session.cfHomeDir)).resolves.toBeUndefined();
      } finally {
        killSpy.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("fails closed without killing a process that takes the reserved port", async () => {
    mocks.isPortFree.mockResolvedValue(false);

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "PORT_UNAVAILABLE",
    });
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });

  it("rejects a tunnel listener owned by a process other than the spawned CF child", async () => {
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-owned",
      pids: [55_001],
    });

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "TUNNEL_OWNER_MISMATCH",
    });
    expect(mocks.updateSessionPid).toHaveBeenCalledWith(
      "session-a",
      44_001,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        timeoutMs: expect.any(Number),
      }),
    );
    expect(mocks.probeInspectorReady).not.toHaveBeenCalled();
  });

  it("cleans up when a closed tunnel child is replaced by a stranger on the port", async () => {
    mocks.inspectPortOwnership.mockImplementation(async () => {
      Object.assign(child, { exitCode: 0 });
      child.emit("close", 1);
      return { status: "not-owned" as const, pids: [55_001] };
    });

    await expect(startDebugger(withCredentials())).rejects.toMatchObject({
      code: "TUNNEL_OWNER_MISMATCH",
    });

    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
    await expect(access(session.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("aborts before creating a session when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(startDebugger(withCredentials({ signal: controller.signal }))).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(mocks.registerNewSession).not.toHaveBeenCalled();
  });

  it("does not spawn a tunnel when cancellation wins the final port check", async () => {
    const controller = new AbortController();
    mocks.isPortFree
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        controller.abort();
        return true;
      });

    await expect(startDebugger(withCredentials({ signal: controller.signal }))).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(mocks.spawnSshTunnel).not.toHaveBeenCalled();
  });
});

describe("stopDebugger", () => {
  let tempDir: string;
  let session: ActiveSession;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cf-debugger-stop-"));
    session = createSession(tempDir, { pid: 77_001, status: "ready" });
    mocks.isPortListening.mockReset();
    mocks.isPidAlive.mockReset();
    mocks.inspectPortOwnership.mockReset();
    mocks.clearSessionStopIntent.mockReset();
    mocks.clearSessionStopIntent.mockResolvedValue(undefined);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session], removed: [] });
    mocks.readSessionSnapshot.mockImplementation(async () => [session]);
    mocks.isPortListening.mockResolvedValueOnce(true).mockResolvedValue(false);
    mocks.inspectListeningProcesses.mockResolvedValue({
      status: "found",
      pids: [session.pid],
    });
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "owned",
      pids: [session.pid],
    });
    mocks.isPidAlive.mockReturnValue(false);
    mocks.removeSession.mockResolvedValue(session);
    mocks.requestSessionStop.mockImplementation(async () => ({
      session: session.status === "ready"
        ? session
        : { ...session, stopRequestedAt: "2026-01-01T00:00:01.000Z" },
      previousStatus: session.status,
    }));
    mocks.sessionCfHomeDir.mockImplementation((id: string) => join(tempDir, id));
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns undefined when no session matches", async () => {
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });
    mocks.readSessionSnapshot.mockResolvedValue([]);

    await expect(stopDebugger({ sessionId: "missing" })).resolves.toBeUndefined();
    expect(mocks.removeSession).not.toHaveBeenCalled();
  });

  it("removes a matching session by key", async () => {
    await withSuccessfulTunnelTermination(session.pid, async (): Promise<void> => {
      const removed = await stopDebugger({ key });

      expect(removed?.sessionId).toBe("session-a");
      expect(removed?.stale).toBe(false);
      expect(mocks.removeSession).toHaveBeenCalledWith("session-a");
      expect(mocks.clearSessionStopIntent).not.toHaveBeenCalled();
    });
  });

  it("stops a session that became ready between its snapshot and the stop claim", async () => {
    const startedAt = new Date().toISOString();
    mocks.readSessionSnapshot.mockImplementation(async () => [
      { ...session, status: "tunneling" as const, startedAt },
    ]);
    mocks.requestSessionStop.mockImplementation(async () => ({
      session: { ...session, startedAt, stopRequestedAt: new Date().toISOString() },
      previousStatus: "ready",
    }));
    let tunnelAlive = true;
    mocks.isPidAlive.mockImplementation((candidate: number) =>
      candidate === process.pid || (Math.abs(candidate) === session.pid && tunnelAlive));
    mocks.inspectPortOwnership.mockImplementation(async () => tunnelAlive
      ? { status: "owned" as const, pids: [session.pid] }
      : { status: "not-listening" as const, pids: [] });
    const killSpy = vi.spyOn(process, "kill").mockImplementation((candidate, signal) => {
      if (Math.abs(candidate) === session.pid && signal === "SIGTERM") {
        tunnelAlive = false;
      }
      return true;
    });
    try {
      // The controller stops polling for stop requests once ready, so a pending stop would be lost.
      await expect(stopDebugger({ sessionId: "session-a" })).resolves.toMatchObject({
        sessionId: "session-a",
        pending: false,
      });
      expect(killSpy).toHaveBeenCalledWith(
        process.platform === "win32" ? session.pid : -session.pid,
        "SIGTERM",
      );
    } finally {
      killSpy.mockRestore();
    }
  });

  it("treats a tunnel that another stop already ended as stopped, not as a cleanup failure", async () => {
    let alive = true;
    mocks.isPidAlive.mockImplementation(
      (candidate: number) => Math.abs(candidate) === session.pid && alive,
    );
    mocks.inspectPortOwnership.mockImplementation(async () => {
      const verdict = alive
        ? { status: "owned" as const, pids: [session.pid] }
        : { status: "not-listening" as const, pids: [] };
      // A concurrent stop ends the tunnel right after this stop's first ownership check.
      alive = false;
      return verdict;
    });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      await expect(stopDebugger({ sessionId: "session-a" })).resolves.toMatchObject({
        sessionId: "session-a",
        pending: false,
      });
      expect(mocks.removeSession).toHaveBeenCalledWith("session-a");
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("treats a tunnel that a racing stop ended during termination as stopped", async () => {
    let alive = true;
    mocks.isPidAlive.mockImplementation(
      (candidate: number) => Math.abs(candidate) === session.pid && alive,
    );
    mocks.inspectPortOwnership.mockImplementation(async () => alive
      ? { status: "owned" as const, pids: [session.pid] }
      : { status: "not-listening" as const, pids: [] });
    // The racing stop already claimed, ended and removed the session, so this stop's claim fails
    // just before it would signal and termination reports "ownership-lost".
    mocks.requestSessionStop.mockImplementation(async () => {
      alive = false;
      return undefined;
    });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      await expect(stopDebugger({ sessionId: "session-a" })).resolves.toMatchObject({
        sessionId: "session-a",
        pending: false,
      });
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("reports stop-intent cleanup failure without resurrecting forgotten state", async () => {
    mocks.clearSessionStopIntent.mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });
    const removed = await stopDebugger({ key });

    expect(removed?.warning).toContain("stop-intent artifact could not be deleted");
    expect(mocks.removeSession).toHaveBeenCalledWith("session-a");
  });

  it("requests cooperative cancellation without deleting a non-ready session", async () => {
    session = createSession(tempDir, {
      cfHomeDir: join(tempDir, "session-a"),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      status: "signaling",
    });
    await mkdir(session.cfHomeDir);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session], removed: [] });
    mocks.requestSessionStop.mockResolvedValue({
      session: { ...session, stopRequestedAt: "2026-01-01T00:00:01.000Z" },
      previousStatus: "signaling",
    });
    mocks.isPidAlive.mockReturnValue(true);
    const killSpy = vi.spyOn(process, "kill");

    try {
      const stopped = await stopDebugger({ sessionId: session.sessionId });

      expect(stopped).toEqual(expect.objectContaining({
        status: "signaling",
        stopRequestedAt: "2026-01-01T00:00:01.000Z",
        stale: false,
        pending: true,
      }));
      expect(mocks.requestSessionStop).toHaveBeenCalledWith(session.sessionId);
      expect(mocks.removeSession).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      await expect(access(session.cfHomeDir)).resolves.toBeUndefined();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("removes a completed stopping record even while its controller remains alive", async () => {
    session = createSession(tempDir, {
      controllerPid: process.pid,
      pid: 77_001,
      tunnelPid: 77_001,
      status: "stopping",
    });
    mocks.readSessionSnapshot.mockImplementation(async () => [session]);
    mocks.requestSessionStop.mockResolvedValue({
      session: { ...session, stopRequestedAt: "2026-01-01T00:00:01.000Z" },
      previousStatus: "stopping",
    });
    mocks.isPidAlive.mockImplementation((pid: number) => pid === process.pid);
    mocks.isPortListening.mockReset().mockResolvedValue(false);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });
    mocks.inspectListeningProcesses.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });

    const stopped = await stopDebugger({ sessionId: session.sessionId });

    expect(stopped).toEqual(expect.objectContaining({ pending: false, stale: true }));
    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
  });

  it("does not signal a PID that no longer owns the recorded tunnel port", async () => {
    mocks.isPortListening.mockResolvedValue(true);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-owned",
      pids: [88_002],
    });
    const killSpy = vi.spyOn(process, "kill");
    try {
      await expect(stopDebugger({ sessionId: session.sessionId })).rejects.toMatchObject({
        code: "TUNNEL_OWNERSHIP_UNVERIFIED",
      });

      expect(killSpy).not.toHaveBeenCalled();
      expect(mocks.removeSession).not.toHaveBeenCalled();
      expect(mocks.requestSessionStop).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("does not signal when ownership is lost after recording the ready-stop intent", async () => {
    mocks.isPidAlive.mockImplementation((pid: number) => pid === session.tunnelPid);
    mocks.inspectPortOwnership
      .mockResolvedValueOnce({ status: "owned", pids: [session.pid] })
      .mockResolvedValueOnce({ status: "owned", pids: [session.pid] })
      .mockResolvedValueOnce({ status: "owned", pids: [session.pid] })
      .mockResolvedValueOnce({ status: "not-owned", pids: [88_002] });
    const killSpy = vi.spyOn(process, "kill");

    try {
      await expect(stopDebugger({ sessionId: session.sessionId })).rejects.toMatchObject({
        code: "TUNNEL_TERMINATION_FAILED",
        message: expect.stringContaining("could not be reverified"),
      });

      expect(mocks.requestSessionStop).toHaveBeenCalledWith(session.sessionId);
      expect(killSpy).not.toHaveBeenCalled();
      expect(mocks.removeSession).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("reports forced removals distinctly in stop-all results", async () => {
    mocks.isPidAlive.mockReturnValue(true);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-owned",
      pids: [88_002],
    });

    const result = await stopAllDebuggers(true);

    expect(result).toMatchObject({
      failed: 0,
      forced: 1,
      pending: 0,
      stale: 0,
      stopped: 0,
    });
    expect(result.outcomes).toContainEqual(expect.objectContaining({
      sessionId: session.sessionId,
      status: "forced",
    }));
  });

  it("retains ready-session evidence when the verified tunnel does not terminate", async () => {
    vi.useFakeTimers();
    mocks.isPortListening.mockReset().mockResolvedValue(true);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "owned",
      pids: [session.tunnelPid],
    });
    mocks.isPidAlive.mockImplementation((pid: number) => pid === session.tunnelPid);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    try {
      const stopping = stopDebugger({ sessionId: session.sessionId });
      const rejection = expect(stopping).rejects.toMatchObject({
        code: "TUNNEL_TERMINATION_FAILED",
      });
      await vi.runAllTimersAsync();
      await rejection;
      expect(mocks.removeSession).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retains startup evidence when an orphan tunnel does not terminate", async () => {
    vi.useFakeTimers();
    session = createSession(tempDir, {
      pid: 77_001,
      tunnelPid: 77_001,
      controllerPid: 77_002,
      status: "tunneling",
    });
    mocks.readSessionSnapshot.mockImplementation(async () => [session]);
    mocks.requestSessionStop.mockResolvedValue({
      session: { ...session, stopRequestedAt: "2026-01-01T00:00:01.000Z" },
      previousStatus: "tunneling",
    });
    mocks.isPortListening.mockReset().mockResolvedValue(true);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "owned",
      pids: [session.tunnelPid],
    });
    mocks.isPidAlive.mockImplementation((pid: number) => pid === session.tunnelPid);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    try {
      const stopping = stopDebugger({ sessionId: session.sessionId });
      const rejection = expect(stopping).rejects.toMatchObject({
        code: "TUNNEL_TERMINATION_FAILED",
      });
      await vi.runAllTimersAsync();
      await rejection;
      expect(mocks.removeSession).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not delete an unowned directory from an active state record", async () => {
    await mkdir(session.cfHomeDir);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });

    await stopDebugger({ sessionId: session.sessionId });

    await expect(access(session.cfHomeDir)).resolves.toBeUndefined();
  });

  it("does not delete an unowned directory from a stale state record", async () => {
    await mkdir(session.cfHomeDir);
    mocks.isPortListening.mockReset().mockResolvedValue(false);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });

    await stopDebugger({ sessionId: session.sessionId });

    await expect(access(session.cfHomeDir)).resolves.toBeUndefined();
  });

  it("deletes the canonical per-session CF home", async () => {
    session = { ...session, cfHomeDir: join(tempDir, session.sessionId) };
    await mkdir(session.cfHomeDir);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session], removed: [] });
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });

    await stopDebugger({ sessionId: session.sessionId });

    await expect(access(session.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("flags a stop result whose canonical CF home could not be deleted", async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    session = { ...session, cfHomeDir: join(tempDir, session.sessionId) };
    const locked = join(session.cfHomeDir, "locked");
    await mkdir(locked, { recursive: true });
    await writeFile(join(locked, "config.json"), "{}", "utf8");
    await chmod(locked, 0o000);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session], removed: [] });
    mocks.inspectPortOwnership.mockResolvedValue({ status: "not-listening", pids: [] });

    try {
      const result = await stopDebugger({ sessionId: session.sessionId });

      // The CLI turns this flag into exit 70; the warning tells a reader what remains.
      expect(result?.homeRetained).toBe(true);
      expect(result?.warning).toContain("could not be deleted");
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it("removes a provably stale session by session id", async () => {
    mocks.isPortListening.mockReset().mockResolvedValue(false);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });

    const removed = await stopDebugger({ sessionId: "session-a" });

    expect(removed?.sessionId).toBe("session-a");
    expect(removed?.stale).toBe(true);
    expect(mocks.removeSession).toHaveBeenCalledWith(session.sessionId);
  });

  it("removes a provably stale session by key", async () => {
    mocks.isPortListening.mockReset().mockResolvedValue(false);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });

    const removed = await stopDebugger({ key });

    expect(removed?.sessionId).toBe("session-a");
    expect(removed?.stale).toBe(true);
  });

  it("fails closed when a partial key matches multiple exact remote targets", async () => {
    const other = createSession(tempDir, {
      sessionId: "session-b",
      pid: 77_002,
      apiEndpoint: "https://api-other.example.com",
      nodePid: 9876,
    });
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session, other], removed: [] });
    mocks.readSessionSnapshot.mockResolvedValue([session, other]);

    await expect(stopDebugger({ key })).rejects.toMatchObject({ code: "SESSION_AMBIGUOUS" });
    expect(mocks.removeSession).not.toHaveBeenCalled();
  });

  it("disambiguates stop by exact API endpoint or remote Node PID", async () => {
    const other = createSession(tempDir, {
      sessionId: "session-b",
      pid: 77_002,
      apiEndpoint: "https://api-other.example.com",
      nodePid: 9876,
      status: "ready",
    });
    const sessions = [session, other];
    mocks.readSessionSnapshot.mockResolvedValue(sessions);
    mocks.inspectPortOwnership.mockResolvedValue({
      status: "not-listening",
      pids: [],
    });
    mocks.requestSessionStop.mockImplementation(
      async (
        sessionId: string,
      ): Promise<
        { readonly session: ActiveSession; readonly previousStatus: SessionStatus } | undefined
      > => {
        const selected = sessions.find((candidate) => candidate.sessionId === sessionId);
        return selected === undefined
          ? undefined
          : { session: selected, previousStatus: selected.status };
      },
    );
    mocks.removeSession.mockImplementation(
      async (sessionId: string): Promise<ActiveSession | undefined> =>
        sessions.find((candidate) => candidate.sessionId === sessionId),
    );

    await expect(
      stopDebugger({ key: { ...key, apiEndpoint: other.apiEndpoint } }),
    ).resolves.toMatchObject({ sessionId: "session-b", stale: true });
    await expect(
      stopDebugger({ key: { ...key, nodePid: 9876 } }),
    ).resolves.toMatchObject({ sessionId: "session-b", stale: true });
    expect(mocks.requestSessionStop).not.toHaveBeenCalled();
    expect(mocks.removeSession).toHaveBeenNthCalledWith(1, "session-b");
    expect(mocks.removeSession).toHaveBeenNthCalledWith(2, "session-b");
  });
});

describe("session readers", () => {
  let tempDir: string;
  let session: ActiveSession;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cf-debugger-readers-"));
    session = createSession(tempDir, { pid: 77_001, status: "ready" });
    // The stopDebugger setup queues an isPortListening value that its tests may leave unused.
    mocks.isPortListening.mockReset();
    mocks.readActiveSessions.mockResolvedValue([]);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [session] });
    mocks.readSessionSnapshot.mockResolvedValue([session]);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("lists healthy active sessions through the pruned state view", async () => {
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session], removed: [] });

    await expect(listSessions()).resolves.toEqual([session]);

    // The full snapshot is read only to tell claimed CF homes from orphans, never to answer.
    expect(mocks.readAndPruneActiveSessions).toHaveBeenCalledTimes(1);
  });

  it("gets a session through the same pruned state view as list", async () => {
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session], removed: [] });

    await expect(getSession(key)).resolves.toEqual(session);

    expect(mocks.readAndPruneActiveSessions).toHaveBeenCalledTimes(1);
  });

  it.each(["list", "status"] as const)(
    "removes the owned CF home of a stale record that %s prunes",
    async (command) => {
      const homesRoot = join(tempDir, "homes");
      mocks.saptoolsDir.mockReturnValue(tempDir);
      mocks.sessionCfHomeDir.mockImplementation((id: string) => join(homesRoot, id));
      const stale = createSession(tempDir, { status: "ready", cfHomeDir: join(homesRoot, "session-a") });
      await mkdir(join(stale.cfHomeDir, ".cf"), { recursive: true });
      mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [stale] });

      await expect(command === "list" ? listSessions() : getSession(key)).resolves.toEqual(
        command === "list" ? [] : undefined,
      );

      await expect(access(stale.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("fails closed when status lookup matches multiple exact remote targets", async () => {
    const other = createSession(tempDir, {
      sessionId: "session-b",
      apiEndpoint: "https://api-other.example.com",
      nodePid: 9876,
    });
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session, other], removed: [] });

    await expect(getSession(key)).rejects.toMatchObject({ code: "SESSION_AMBIGUOUS" });
  });

  it("disambiguates status by exact API endpoint or remote Node PID", async () => {
    const other = createSession(tempDir, {
      sessionId: "session-b",
      apiEndpoint: "https://api-other.example.com",
      nodePid: 9876,
    });
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [session, other], removed: [] });

    await expect(getSession({
      ...key,
      apiEndpoint: other.apiEndpoint,
    })).resolves.toEqual(other);
    await expect(getSession({
      ...key,
      nodePid: 9876,
    })).resolves.toEqual(other);
  });
});
