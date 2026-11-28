import { access, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import nodeProcess from "node:process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CF_DEBUGGER_HOMES_DIRNAME, CF_DEBUGGER_LOCK_FILENAME } from "../../src/paths.js";

const mocks = vi.hoisted(() => ({
  inspectListeningProcesses: vi.fn(),
  inspectProcessIdentity: vi.fn(),
  inspectSessionHealth: vi.fn(),
  isPortListening: vi.fn(),
  readProcessIdentity: vi.fn(),
}));

vi.mock("../../src/network/ports.js", () => ({
  inspectListeningProcesses: mocks.inspectListeningProcesses,
  isPortListening: mocks.isPortListening,
}));

vi.mock("../../src/session-state/store.js", () => ({
  inspectSessionHealth: mocks.inspectSessionHealth,
}));

vi.mock("../../src/debug-session/process-identity.js", () => ({
  inspectProcessIdentity: mocks.inspectProcessIdentity,
  readProcessIdentity: mocks.readProcessIdentity,
}));

const { recheckAndRemoveOrphanHome, runDoctor } = await import("../../src/debug-session/doctor.js");

const HOUR_MS = 60 * 60 * 1_000;
const OWNER_PID = 41_101;
const OWNER_IDENTITY = "linux:v1:12345";
const LOCK_NAME = CF_DEBUGGER_LOCK_FILENAME;
const RECOVERY_NAME = `${CF_DEBUGGER_LOCK_FILENAME}.recovery`;

type PidProbe = "alive" | "dead" | "permission-denied";

function lockOwner(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    hostname: hostname(),
    pid: OWNER_PID,
    processIdentity: OWNER_IDENTITY,
    token: "lock-token",
    version: "1",
    ...overrides,
  };
}

function stubPidProbe(result: PidProbe): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(nodeProcess, "kill").mockImplementation((): true => {
    if (result === "alive") {
      return true;
    }
    const code = result === "dead" ? "ESRCH" : "EPERM";
    throw Object.assign(new Error(`kill ${code}`), { code });
  });
}

async function exists(path: string): Promise<boolean> {
  return await access(path).then(() => true, () => false);
}

describe("doctor state-lock cleanup eligibility", () => {
  let originalHome: string | undefined;
  let tempHome: string;
  let toolsDir: string;

  async function writeLock(name: string, owner: unknown, ageMs: number): Promise<string> {
    const path = join(toolsDir, name);
    await writeFile(path, typeof owner === "string" ? owner : `${JSON.stringify(owner)}\n`, "utf8");
    const modifiedAt = new Date(Date.now() - ageMs);
    await utimes(path, modifiedAt, modifiedAt);
    return path;
  }

  async function writeLockPair(owner: unknown): Promise<{ lock: string; recovery: string }> {
    return {
      lock: await writeLock(LOCK_NAME, owner, 2 * HOUR_MS),
      recovery: await writeLock(RECOVERY_NAME, owner, 48 * HOUR_MS),
    };
  }

  beforeEach(async (): Promise<void> => {
    vi.resetAllMocks();
    originalHome = process.env["HOME"];
    tempHome = await mkdtemp(join(tmpdir(), "cf-debugger-doctor-locks-"));
    process.env["HOME"] = tempHome;
    toolsDir = join(tempHome, ".saptools");
    await mkdir(toolsDir, { recursive: true });
    mocks.isPortListening.mockResolvedValue(false);
  });

  afterEach(async (): Promise<void> => {
    vi.restoreAllMocks();
    if (originalHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = originalHome;
    }
    await rm(tempHome, { recursive: true, force: true });
  });

  it("gives up an orphan-home recheck within the lock wait it is given, leaving the home", async () => {
    // The unclaimed-home sweep passes a one-second wait; losing it would cost ten seconds per home.
    stubPidProbe("alive");
    await writeLock(LOCK_NAME, lockOwner(), 0);
    const home = join(toolsDir, CF_DEBUGGER_HOMES_DIRNAME, "safe-orphan");
    await mkdir(home, { recursive: true });

    const started = Date.now();
    await expect(recheckAndRemoveOrphanHome("safe-orphan", home, { timeoutMs: 50 }))
      .rejects.toMatchObject({ code: "STATE_LOCK_TIMEOUT" });

    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(exists(home)).resolves.toBe(true);
  });

  it("keeps a lock younger than one hour without probing its owner", async () => {
    const kill = stubPidProbe("dead");
    const lock = await writeLock(LOCK_NAME, lockOwner(), 30 * 60 * 1_000);

    const report = await runDoctor({ cleanup: true });

    expect(report.artifacts).toEqual([{
      kind: "state-lock",
      path: lock,
      ageMs: expect.any(Number),
      cleanupEligible: false,
      cleanupStatus: "not-eligible",
    }]);
    expect(report.cleanedPaths).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
    expect(mocks.inspectProcessIdentity).not.toHaveBeenCalled();
    await expect(exists(lock)).resolves.toBe(true);
  });

  it.each([
    ["state-lock", LOCK_NAME],
    ["state-recovery", RECOVERY_NAME],
  ] as const)("removes a stale %s whose same-host owner PID is gone", async (kind, name) => {
    const kill = stubPidProbe("dead");
    const lock = await writeLock(name, lockOwner(), 2 * HOUR_MS);

    const report = await runDoctor({ cleanup: true });

    expect(report.artifacts).toEqual([expect.objectContaining({
      kind,
      path: lock,
      cleanupEligible: true,
      cleanupStatus: "removed",
    })]);
    expect(report.cleanedPaths).toEqual([lock]);
    expect(kill.mock.calls).toEqual([[OWNER_PID, 0]]);
    expect(mocks.inspectProcessIdentity).not.toHaveBeenCalled();
    await expect(exists(lock)).resolves.toBe(false);
  });

  it("removes a stale lock whose live PID now belongs to a different process", async () => {
    stubPidProbe("alive");
    mocks.inspectProcessIdentity.mockResolvedValue("mismatch");
    const lock = await writeLock(LOCK_NAME, lockOwner(), 2 * HOUR_MS);

    const report = await runDoctor({ cleanup: true });

    expect(report.artifacts).toEqual([expect.objectContaining({
      path: lock,
      cleanupEligible: true,
      cleanupStatus: "removed",
    })]);
    expect(mocks.inspectProcessIdentity).toHaveBeenCalledWith(OWNER_PID, OWNER_IDENTITY);
    await expect(exists(lock)).resolves.toBe(false);
  });

  it("keeps even a day-old lock while its live owner identity still matches", async () => {
    stubPidProbe("alive");
    mocks.inspectProcessIdentity.mockResolvedValue("match");
    const lock = await writeLock(LOCK_NAME, lockOwner(), 48 * HOUR_MS);

    const report = await runDoctor({ cleanup: true });

    expect(report.artifacts).toEqual([expect.objectContaining({
      path: lock,
      cleanupEligible: false,
      cleanupStatus: "not-eligible",
    })]);
    await expect(exists(lock)).resolves.toBe(true);
  });

  it.each([
    ["its identity cannot be compared", lockOwner(), "alive", "unavailable"],
    ["it predates identity tokens", lockOwner({ processIdentity: undefined }), "alive", undefined],
    [
      "the PID probe is not permitted",
      lockOwner({ processIdentity: undefined }),
      "permission-denied",
      undefined,
    ],
  ] as const)(
    "waits 24 hours before offering cleanup of a live owner's lock when %s",
    async (_name, owner, probe, verdict) => {
      stubPidProbe(probe);
      mocks.inspectProcessIdentity.mockResolvedValue(verdict);
      const { lock, recovery } = await writeLockPair(owner);

      const report = await runDoctor();

      expect(report.artifacts).toEqual([
        expect.objectContaining({ path: lock, cleanupEligible: false, cleanupStatus: "not-eligible" }),
        expect.objectContaining({
          path: recovery,
          cleanupEligible: true,
          cleanupStatus: "not-requested",
        }),
      ]);
      expect(mocks.inspectProcessIdentity).toHaveBeenCalledTimes(verdict === undefined ? 0 : 2);
      await expect(exists(lock)).resolves.toBe(true);
      await expect(exists(recovery)).resolves.toBe(true);
    },
  );

  it("applies the 24-hour limit to locks owned by another host without probing PIDs", async () => {
    const kill = stubPidProbe("dead");
    const { lock, recovery } = await writeLockPair(lockOwner({ hostname: "other-host.example" }));

    const report = await runDoctor();

    expect(report.artifacts).toEqual([
      expect.objectContaining({ path: lock, cleanupEligible: false }),
      expect.objectContaining({ path: recovery, cleanupEligible: true }),
    ]);
    expect(kill).not.toHaveBeenCalled();
  });

  it.each([
    ["is not JSON", "{\"hostname\":"],
    ["is null", null],
    ["is a number", 42],
    ["has a non-string hostname", lockOwner({ hostname: 7 })],
    ["has a string PID", lockOwner({ pid: String(OWNER_PID) })],
    ["has a fractional PID", lockOwner({ pid: 1.5 })],
    ["has a non-positive PID", lockOwner({ pid: 0 })],
    ["has a non-string identity", lockOwner({ processIdentity: 5 })],
    ["has an empty identity", lockOwner({ processIdentity: "" })],
    ["has no token", lockOwner({ token: undefined })],
  ])("treats an owner record that %s as unknown until it is 24 hours old", async (_name, owner) => {
    const kill = stubPidProbe("dead");
    const { lock, recovery } = await writeLockPair(owner);

    const report = await runDoctor({ cleanup: true });

    expect(report.artifacts).toEqual([
      expect.objectContaining({ path: lock, cleanupEligible: false, cleanupStatus: "not-eligible" }),
      expect.objectContaining({ path: recovery, cleanupEligible: true, cleanupStatus: "removed" }),
    ]);
    expect(kill).not.toHaveBeenCalled();
    expect(mocks.inspectProcessIdentity).not.toHaveBeenCalled();
    await expect(exists(lock)).resolves.toBe(true);
    await expect(exists(recovery)).resolves.toBe(false);
  });
});
