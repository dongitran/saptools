import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import nodeProcess from "node:process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CF_DEBUGGER_HOMES_DIRNAME,
  CF_DEBUGGER_LOCK_FILENAME,
  CF_DEBUGGER_STATE_FILENAME,
  CF_DEBUGGER_STOP_INTENT_PREFIX,
} from "../../src/paths.js";
import type { ActiveSession } from "../../src/types.js";

const mocks = vi.hoisted(() => ({
  inspectListeningProcesses: vi.fn(),
  inspectSessionHealth: vi.fn(),
  isPortListening: vi.fn(),
}));

vi.mock("../../src/network/ports.js", () => ({
  inspectListeningProcesses: mocks.inspectListeningProcesses,
  isPortListening: mocks.isPortListening,
}));

vi.mock("../../src/session-state/store.js", () => ({
  inspectSessionHealth: mocks.inspectSessionHealth,
}));

const { recheckAndRemoveOrphanHome, runDoctor } = await import("../../src/debug-session/doctor.js");

function createSession(home: string, overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    sessionId: "session-a",
    pid: process.pid,
    controllerPid: process.pid,
    controllerProcessIdentity: "test-controller-identity",
    hostname: hostname(),
    region: "eu10",
    org: "org-a",
    space: "dev",
    app: "demo-app",
    process: "web",
    instance: 0,
    apiEndpoint: "https://api.example.com",
    localPort: 20_123,
    remotePort: 9229,
    cfHomeDir: home,
    startedAt: new Date().toISOString(),
    status: "starting",
    ...overrides,
  };
}

async function expectMissing(path: string): Promise<void> {
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
}

describe("doctor and garbage collection", () => {
  let originalHome: string | undefined;
  let tempHome: string;
  let toolsDir: string;

  beforeEach(async (): Promise<void> => {
    originalHome = process.env["HOME"];
    tempHome = await mkdtemp(join(tmpdir(), "cf-debugger-doctor-"));
    process.env["HOME"] = tempHome;
    toolsDir = join(tempHome, ".saptools");
    await mkdir(toolsDir, { recursive: true });
    mocks.inspectSessionHealth.mockResolvedValue({
      status: "healthy",
      reason: "test session is healthy",
    });
    mocks.isPortListening.mockImplementation(
      async (port: number): Promise<boolean> => port === 20_555,
    );
    mocks.inspectListeningProcesses.mockResolvedValue({
      status: "found",
      pids: [9_001],
    });
  });

  it("reports an unreadable CF homes root instead of failing", async (): Promise<void> => {
    if (process.getuid?.() === 0) {
      return;
    }
    const homesRoot = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME);
    await mkdir(join(homesRoot, "orphan-session"), { recursive: true, mode: 0o700 });
    await chmod(homesRoot, 0o000);
    try {
      const report = await runDoctor({ cleanup: true });

      // list, status and start skip the same homes silently, so doctor must still say so.
      expect(report.warnings).toContainEqual(
        expect.stringContaining(`Could not read CF homes at ${homesRoot}`),
      );
      expect(report.orphanHomes).toEqual([]);
    } finally {
      await chmod(homesRoot, 0o700);
    }
  });

  it("keeps an orphan home while an invalid-state backup exists, when the caller asks", async () => {
    // A repair can drop a record between a sweep's snapshot and its recheck; only the backup,
    // checked under the same lock, still shows that the record existed.
    const home = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME, "safe-orphan");
    await mkdir(home, { recursive: true });
    await writeFile(join(toolsDir, `${CF_DEBUGGER_STATE_FILENAME}.corrupt-race`), "{", "utf8");

    await expect(
      recheckAndRemoveOrphanHome("safe-orphan", home, undefined, { keepWhileInvalidStateBackup: true }),
    ).resolves.toBe("skipped");
    await expect(access(home)).resolves.toBeUndefined();
    // doctor --cleanup decides about these homes itself, so without the option the home goes.
    await expect(recheckAndRemoveOrphanHome("safe-orphan", home)).resolves.toBe("removed");
    await expectMissing(home);
  });

  async function createOrphanAndStrayHomes(): Promise<{ orphanHome: string; strayFile: string }> {
    const homesRoot = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME);
    const orphanHome = join(homesRoot, "orphan-session");
    const strayFile = join(homesRoot, "stray-session");
    await mkdir(orphanHome, { recursive: true });
    await writeFile(strayFile, "metadata", "utf8");
    return { orphanHome, strayFile };
  }

  afterEach(async (): Promise<void> => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    if (originalHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = originalHome;
    }
    await rm(tempHome, { recursive: true, force: true });
  });

  it("reports state health, orphan homes, unclaimed ports, and legacy tokens read-only", async () => {
    const homesRoot = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME);
    const claimedHome = join(homesRoot, "session-a");
    const orphanHome = join(homesRoot, "session-orphan");
    await mkdir(claimedHome, { recursive: true });
    await mkdir(orphanHome, { recursive: true });
    const session = createSession(claimedHome);
    await writeFile(
      join(toolsDir, CF_DEBUGGER_STATE_FILENAME),
      JSON.stringify({ version: "2", sessions: [session] }),
      "utf8",
    );
    const legacyState = join(toolsDir, "cf-debugger-state.json");
    const legacyHomes = join(toolsDir, "cf-debugger-homes");
    await writeFile(legacyState, "{}", "utf8");
    await mkdir(legacyHomes);
    const corruptBackup = join(
      toolsDir,
      `${CF_DEBUGGER_STATE_FILENAME}.corrupt-2026-01-01`,
    );
    await writeFile(corruptBackup, "evidence", "utf8");

    const report = await runDoctor();

    expect(report.sessions).toEqual([{
      session,
      health: { status: "healthy", reason: "test session is healthy" },
    }]);
    expect(report.orphanHomes).toEqual([{
      sessionId: "session-orphan",
      path: orphanHome,
      cleanupEligible: true,
      cleanupStatus: "not-requested",
    }]);
    expect(report.unclaimedPorts).toEqual([{
      port: 20_555,
      pids: [9_001],
      ownerStatus: "found",
    }]);
    expect(report.artifacts).toEqual([
      expect.objectContaining({
        kind: "corrupt-backup",
        path: corruptBackup,
        cleanupEligible: false,
        cleanupStatus: "not-eligible",
        note: expect.stringContaining("debugger session metadata"),
        manualRemovalCommand: `rm -- '${corruptBackup}'`,
      }),
    ]);
    expect(report.legacy.warning).toContain("live CF refresh and access tokens");
    expect(report.legacy.inspectionWarnings).toEqual([
      "Legacy v1 state has an invalid structure.",
    ]);
    expect(report.legacy.sessions).toBeUndefined();
    expect(report.legacy.manualRemovalCommand).toContain(legacyHomes);
    expect(report.legacy.manualRemovalCommand).toContain(legacyState);
    expect(report.legacy.manualRemovalCommand).toContain(
      join(toolsDir, "cf-debugger-state.lock"),
    );
    expect(report.cleanedPaths).toEqual([]);
    expect(mocks.isPortListening).not.toHaveBeenCalledWith(20_123);
    await expect(access(orphanHome)).resolves.toBeUndefined();
    await expect(access(legacyHomes)).resolves.toBeUndefined();
    await expect(access(corruptBackup)).resolves.toBeUndefined();
  });

  it("cleans only canonical orphan homes and stale package-owned artifacts", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    const homesRoot = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME);
    const orphanHome = join(homesRoot, "safe-orphan");
    const unsafeHome = join(homesRoot, "unsafe name");
    await mkdir(orphanHome, { recursive: true });
    await mkdir(unsafeHome, { recursive: true });

    const tempArtifact = join(
      toolsDir,
      `${CF_DEBUGGER_STATE_FILENAME}.test-uuid.tmp`,
    );
    const staleRecovery = join(
      toolsDir,
      `${CF_DEBUGGER_LOCK_FILENAME}.recovery`,
    );
    const corruptBackup = join(toolsDir, `${CF_DEBUGGER_STATE_FILENAME}.corrupt-test`);
    const stopIntent = join(
      toolsDir,
      `${CF_DEBUGGER_STOP_INTENT_PREFIX}orphan-session.stop`,
    );
    await writeFile(tempArtifact, "partial", "utf8");
    await writeFile(staleRecovery, "malformed", "utf8");
    await writeFile(corruptBackup, "evidence", "utf8");
    await writeFile(stopIntent, "", "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await Promise.all([
      utimes(tempArtifact, old, old),
      utimes(staleRecovery, old, old),
      utimes(corruptBackup, old, old),
      utimes(stopIntent, old, old),
    ]);

    const legacyState = join(toolsDir, "cf-debugger-state.json");
    const legacyHomes = join(toolsDir, "cf-debugger-homes");
    await writeFile(legacyState, "{}", "utf8");
    await mkdir(legacyHomes);

    const report = await runDoctor({ cleanup: true });

    await expectMissing(orphanHome);
    await expectMissing(tempArtifact);
    await expectMissing(staleRecovery);
    await expect(access(unsafeHome)).resolves.toBeUndefined();
    await expect(access(corruptBackup)).resolves.toBeUndefined();
    await expectMissing(stopIntent);
    await expect(access(legacyState)).resolves.toBeUndefined();
    await expect(access(legacyHomes)).resolves.toBeUndefined();
    expect(report.cleanedPaths).toEqual(expect.arrayContaining([
      orphanHome,
      tempArtifact,
      staleRecovery,
      stopIntent,
    ]));
    expect(report.orphanHomes).toContainEqual(expect.objectContaining({
      sessionId: "unsafe name",
      cleanupEligible: false,
      cleanupStatus: "not-eligible",
    }));
    expect(report.artifacts).toContainEqual(expect.objectContaining({
      path: corruptBackup,
      cleanupEligible: false,
      cleanupStatus: "not-eligible",
      note: expect.stringContaining("Preserved recovery evidence"),
      manualRemovalCommand: `rm -- '${corruptBackup}'`,
    }));
    expect(report.artifacts).toContainEqual(expect.objectContaining({
      kind: "stop-intent",
      path: stopIntent,
      cleanupStatus: "removed",
    }));
  });

  it("refuses a symlinked homes root without touching its external target", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    const outside = join(tempHome, "outside-homes");
    const externalHome = join(outside, "external-session");
    const sentinel = join(externalHome, "SENTINEL.txt");
    await mkdir(externalHome, { recursive: true });
    await writeFile(sentinel, "keep", "utf8");
    await symlink(outside, join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME), "dir");

    const report = await runDoctor({ cleanup: true });

    expect(report.orphanHomes).toEqual([]);
    expect(report.warnings).toContainEqual(
      expect.stringContaining("is a symbolic link; refusing to traverse it"),
    );
    await expect(access(sentinel)).resolves.toBeUndefined();
  });

  it("reports non-directory home entries but never removes them", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    const homesRoot = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME);
    const strayFile = join(homesRoot, "stray-session");
    const linkedEntry = join(homesRoot, "linked-session");
    await mkdir(homesRoot, { recursive: true });
    await writeFile(strayFile, "metadata", "utf8");
    await symlink(strayFile, linkedEntry);

    const report = await runDoctor({ cleanup: true });

    expect(report.orphanHomes).toEqual([
      {
        sessionId: "linked-session",
        path: linkedEntry,
        cleanupEligible: false,
        cleanupStatus: "not-eligible",
        reason: "entry is a symbolic link, not a debugger CF home directory",
      },
      {
        sessionId: "stray-session",
        path: strayFile,
        cleanupEligible: false,
        cleanupStatus: "not-eligible",
        reason: "entry is not a directory",
      },
    ]);
    await expect(access(strayFile)).resolves.toBeUndefined();
    await expect(access(linkedEntry)).resolves.toBeUndefined();
  });

  it("reports PID-only compatibility when an identity token is absent", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    const homesRoot = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME);
    const startingWithIdentity = createSession(join(homesRoot, "starting-session"), {
      sessionId: "starting-session",
    });
    const { controllerProcessIdentity, ...starting } = startingWithIdentity;
    expect(controllerProcessIdentity).toBe("test-controller-identity");
    const ready = createSession(join(homesRoot, "ready-session"), {
      sessionId: "ready-session",
      status: "ready",
      tunnelPid: process.pid,
    });
    await writeFile(
      join(toolsDir, CF_DEBUGGER_STATE_FILENAME),
      JSON.stringify({ version: "2", sessions: [starting, ready] }),
      "utf8",
    );

    const report = await runDoctor();

    for (const finding of report.sessions) {
      if (process.platform === "linux" || process.platform === "darwin") {
        expect(finding.health.reason).toContain("PID-only compatibility is in use");
        expect(finding.health.reason).toContain("older cf-debugger");
      } else {
        expect(finding.health.reason).toBe("test session is healthy");
      }
    }
  });

  it("reports legacy home count and claimed session liveness without mutating v1 artifacts", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    const alivePid = 41_001;
    const deadPid = 41_002;
    const foreignPid = 41_003;
    const killSpy = vi.spyOn(nodeProcess, "kill").mockImplementation((pid, signal): true => {
      expect(signal).toBe(0);
      if (pid === alivePid) {
        return true;
      }
      if (pid === deadPid) {
        const error = new Error("no such process");
        Object.defineProperty(error, "code", { value: "ESRCH" });
        throw error;
      }
      throw new Error(`Unexpected PID probe: ${pid.toString()}`);
    });
    const legacyStatePath = join(toolsDir, "cf-debugger-state.json");
    const legacyHomesPath = join(toolsDir, "cf-debugger-homes");
    const firstHome = join(legacyHomesPath, "legacy-alive");
    const secondHome = join(legacyHomesPath, "legacy-dead");
    const sentinel = join(firstHome, "SENTINEL.txt");
    await mkdir(firstHome, { recursive: true });
    await mkdir(secondHome, { recursive: true });
    await writeFile(sentinel, "keep", "utf8");
    await writeFile(join(legacyHomesPath, "README.txt"), "not a home", "utf8");
    const legacyState = `${JSON.stringify({
      version: "1",
      sessions: [
        {
          sessionId: "legacy-alive",
          pid: alivePid,
          localPort: 29_991,
          hostname: hostname(),
        },
        {
          sessionId: "legacy-dead",
          pid: deadPid,
          localPort: 29_992,
          hostname: hostname(),
        },
        {
          sessionId: "legacy-foreign",
          pid: foreignPid,
          localPort: 29_993,
          hostname: "other-host",
        },
        "malformed",
      ],
    }, null, 2)}\n`;
    await writeFile(legacyStatePath, legacyState, "utf8");

    const report = await runDoctor({ cleanup: true });

    expect(report.legacy.homeCount).toBe(2);
    expect(report.legacy.sessions).toEqual([
      {
        index: 0,
        sessionId: "legacy-alive",
        pid: alivePid,
        localPort: 29_991,
        hostname: hostname(),
        liveness: "alive",
        reason: "PID exists, but v1 state cannot prove process identity or tunnel ownership",
      },
      {
        index: 1,
        sessionId: "legacy-dead",
        pid: deadPid,
        localPort: 29_992,
        hostname: hostname(),
        liveness: "not-running",
      },
      {
        index: 2,
        sessionId: "legacy-foreign",
        pid: foreignPid,
        localPort: 29_993,
        hostname: "other-host",
        liveness: "unverified",
        reason: "legacy session belongs to host other-host; local PID was not probed",
      },
      {
        index: 3,
        liveness: "unverified",
        reason: "legacy session entry is not an object",
      },
    ]);
    expect(killSpy.mock.calls).toEqual([
      [alivePid, 0],
      [deadPid, 0],
    ]);
    await expect(access(sentinel)).resolves.toBeUndefined();
    await expect(readFile(legacyStatePath, "utf8")).resolves.toBe(legacyState);
    expect(report.cleanedPaths).not.toContain(firstHome);
    expect(report.cleanedPaths).not.toContain(legacyStatePath);
  });

  it("keeps valid state findings when another entry is malformed", async () => {
    const session = createSession(join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME, "session-a"));
    const droppedHome = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME, "dropped-session");
    const droppedStopIntent = join(
      toolsDir,
      `${CF_DEBUGGER_STOP_INTENT_PREFIX}dropped-session.stop`,
    );
    await mkdir(droppedHome, { recursive: true });
    await writeFile(droppedStopIntent, "", "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await utimes(droppedStopIntent, old, old);
    await writeFile(
      join(toolsDir, CF_DEBUGGER_STATE_FILENAME),
      JSON.stringify({ version: "2", sessions: [session, { sessionId: "dropped-session" }] }),
      "utf8",
    );
    mocks.inspectSessionHealth.mockRejectedValue(new Error("owner tool unavailable"));
    mocks.isPortListening.mockImplementation(
      async (port: number): Promise<boolean> => port === 20_556,
    );
    mocks.inspectListeningProcesses.mockResolvedValue({
      status: "unverified",
      reason: "lsof is unavailable",
    });

    const report = await runDoctor({ cleanup: true });

    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]?.health).toEqual({
      status: "unverified",
      reason: "health inspection failed: owner tool unavailable",
    });
    expect(report.warnings).toContain(
      "Dropped state entry: session[1]: invalid entry.",
    );
    expect(report.warnings).toContain(
      "Skipped orphan-home and stop-intent cleanup because debugger state was incomplete or invalid.",
    );
    await expect(access(droppedHome)).resolves.toBeUndefined();
    await expect(access(droppedStopIntent)).resolves.toBeUndefined();
    expect(report.orphanHomes).toContainEqual({
      sessionId: "dropped-session",
      path: droppedHome,
      cleanupEligible: true,
      cleanupStatus: "skipped",
    });
    expect(report.artifacts).toContainEqual(expect.objectContaining({
      kind: "stop-intent",
      path: droppedStopIntent,
      cleanupEligible: false,
      cleanupStatus: "skipped",
    }));
    expect(report.unclaimedPorts).toEqual([{
      port: 20_556,
      pids: [],
      ownerStatus: "unverified",
      reason: "lsof is unavailable",
    }]);
    expect(report.legacy.warning).toBeUndefined();
  });

  it.each([
    ["contains invalid JSON", "{not json", "Debugger state contains invalid JSON."],
    ["has a non-object root", "null", "Debugger state is invalid: root is not an object."],
    [
      "has an unsupported version",
      JSON.stringify({ version: "1", sessions: [] }),
      "Debugger state is invalid: unsupported or missing version.",
    ],
    [
      "has a non-array session list",
      JSON.stringify({ version: "2", sessions: {} }),
      "Debugger state is invalid: sessions is not an array.",
    ],
  ])("refuses orphan-home cleanup when the v2 state %s", async (_name, content, warning) => {
    mocks.isPortListening.mockResolvedValue(false);
    await writeFile(join(toolsDir, CF_DEBUGGER_STATE_FILENAME), content, "utf8");
    const { orphanHome, strayFile } = await createOrphanAndStrayHomes();

    const report = await runDoctor({ cleanup: true });

    expect(report.warnings).toEqual(expect.arrayContaining([
      warning,
      "Skipped orphan-home and stop-intent cleanup because debugger state was incomplete or invalid.",
    ]));
    expect(report.orphanHomes).toEqual([
      {
        sessionId: "orphan-session",
        path: orphanHome,
        cleanupEligible: true,
        cleanupStatus: "skipped",
      },
      {
        sessionId: "stray-session",
        path: strayFile,
        cleanupEligible: false,
        cleanupStatus: "not-eligible",
        reason: "entry is not a directory",
      },
    ]);
    expect(report.cleanedPaths).toEqual([]);
    await expect(access(orphanHome)).resolves.toBeUndefined();
  });

  it("refuses orphan-home cleanup when the v2 state file cannot be read", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    await mkdir(join(toolsDir, CF_DEBUGGER_STATE_FILENAME));
    const { orphanHome } = await createOrphanAndStrayHomes();

    const report = await runDoctor({ cleanup: true });

    expect(report.warnings).toContainEqual(
      expect.stringMatching(/^Could not read debugger state: EISDIR/),
    );
    expect(report.orphanHomes).toContainEqual(expect.objectContaining({
      path: orphanHome,
      cleanupStatus: "skipped",
    }));
    await expect(access(orphanHome)).resolves.toBeUndefined();
  });

  it("reports reasons and pending cleanup without touching files when cleanup is not requested", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    const { orphanHome, strayFile } = await createOrphanAndStrayHomes();
    const tempArtifact = join(toolsDir, `${CF_DEBUGGER_STATE_FILENAME}.pending.tmp`);
    await writeFile(tempArtifact, "partial", "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await utimes(tempArtifact, old, old);

    const report = await runDoctor();

    expect(report.orphanHomes).toEqual([
      {
        sessionId: "orphan-session",
        path: orphanHome,
        cleanupEligible: true,
        cleanupStatus: "not-requested",
      },
      {
        sessionId: "stray-session",
        path: strayFile,
        cleanupEligible: false,
        cleanupStatus: "not-requested",
        reason: "entry is not a directory",
      },
    ]);
    expect(report.artifacts).toEqual([expect.objectContaining({
      kind: "state-temp",
      path: tempArtifact,
      cleanupEligible: true,
      cleanupStatus: "not-requested",
    })]);
    expect(report.cleanedPaths).toEqual([]);
    await expect(access(orphanHome)).resolves.toBeUndefined();
    await expect(access(tempArtifact)).resolves.toBeUndefined();
  });

  it("omits a managed-port listener that is gone before its owner is inspected", async () => {
    mocks.isPortListening.mockImplementation(
      async (port: number): Promise<boolean> => port === 20_557,
    );
    mocks.inspectListeningProcesses.mockResolvedValue({ status: "not-listening", pids: [] });

    const report = await runDoctor();

    expect(mocks.inspectListeningProcesses).toHaveBeenCalledWith(20_557);
    expect(report.unclaimedPorts).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("returns an empty report without creating ~/.saptools when it does not exist", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    await rm(toolsDir, { recursive: true, force: true });

    const report = await runDoctor({ cleanup: true });

    expect(report).toEqual({
      sessions: [],
      orphanHomes: [],
      unclaimedPorts: [],
      artifacts: [],
      legacy: {
        statePath: join(toolsDir, "cf-debugger-state.json"),
        statePresent: false,
        homesPath: join(toolsDir, "cf-debugger-homes"),
        homesPresent: false,
        homeCount: 0,
      },
      warnings: [],
      cleanedPaths: [],
    });
    await expectMissing(toolsDir);
  });

  it("reports incomplete legacy entries, unverifiable PIDs, and a non-directory homes root", async () => {
    mocks.isPortListening.mockResolvedValue(false);
    const otherUserPid = 41_005;
    const killSpy = vi.spyOn(nodeProcess, "kill").mockImplementation((): true => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    const legacyHomes = join(toolsDir, "cf-debugger-homes");
    await writeFile(legacyHomes, "not a directory", "utf8");
    await writeFile(join(toolsDir, "cf-debugger-state.json"), JSON.stringify({
      version: "1",
      sessions: [
        { sessionId: "no-pid", hostname: hostname() },
        { pid: 41_004, localPort: 70_000 },
        { sessionId: "other-user", pid: otherUserPid, localPort: 29_995, hostname: hostname() },
      ],
    }), "utf8");

    const report = await runDoctor({ cleanup: true });

    expect(report.legacy.sessions).toEqual([
      {
        index: 0,
        sessionId: "no-pid",
        hostname: hostname(),
        liveness: "unverified",
        reason: "legacy session has no valid PID",
      },
      {
        index: 1,
        pid: 41_004,
        liveness: "unverified",
        reason: "legacy session has no valid hostname",
      },
      {
        index: 2,
        sessionId: "other-user",
        pid: otherUserPid,
        localPort: 29_995,
        hostname: hostname(),
        liveness: "unverified",
        reason: "PID liveness check failed: kill EPERM",
      },
    ]);
    expect(report.legacy.homesPresent).toBe(true);
    expect(report.legacy.homeCount).toBeUndefined();
    expect(report.legacy.inspectionWarnings).toEqual([
      "Legacy v1 homes root is not a real directory; it was not traversed.",
    ]);
    expect(killSpy.mock.calls).toEqual([[otherUserPid, 0]]);
    await expect(readFile(legacyHomes, "utf8")).resolves.toBe("not a directory");
  });

  it.each([
    [
      "is not an object",
      async (path: string): Promise<void> => {
        await writeFile(path, "null", "utf8");
      },
      /^Legacy v1 state is not an object\.$/,
    ],
    [
      "cannot be read",
      async (path: string): Promise<void> => {
        await mkdir(path);
      },
      /^Could not read legacy v1 state: EISDIR/,
    ],
  ])("warns when the legacy v1 state %s", async (_name, prepare, warning) => {
    mocks.isPortListening.mockResolvedValue(false);
    await prepare(join(toolsDir, "cf-debugger-state.json"));

    const report = await runDoctor();

    expect(report.legacy.statePresent).toBe(true);
    expect(report.legacy.sessions).toBeUndefined();
    expect(report.legacy.inspectionWarnings).toEqual([expect.stringMatching(warning)]);
    expect(report.legacy.warning).toContain("live CF refresh and access tokens");
  });
});
