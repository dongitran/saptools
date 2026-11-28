import {
  access,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActiveSession } from "../../src/types.js";

const mocks = vi.hoisted(() => ({
  recheckAndRemoveOrphanHome: vi.fn(),
  isOwnedSessionCfHomeDir: vi.fn(),
  readAndPruneActiveSessions: vi.fn(),
  readSessionSnapshot: vi.fn(),
  saptoolsDir: vi.fn(),
}));

// doctor's own tests cover how it rechecks a home under the state lock before removing it.
vi.mock("../../src/debug-session/doctor.js", () => ({
  recheckAndRemoveOrphanHome: mocks.recheckAndRemoveOrphanHome,
}));

vi.mock("../../src/paths.js", () => ({
  CF_DEBUGGER_HOMES_DIRNAME: "cf-debugger-homes-v2",
  CF_DEBUGGER_LOCK_FILENAME: "cf-debugger-state-v2.lock",
  CF_DEBUGGER_STATE_FILENAME: "cf-debugger-state-v2.json",
  isOwnedSessionCfHomeDir: mocks.isOwnedSessionCfHomeDir,
  saptoolsDir: mocks.saptoolsDir,
}));

vi.mock("../../src/state.js", () => ({
  readAndPruneActiveSessions: mocks.readAndPruneActiveSessions,
  readSessionSnapshot: mocks.readSessionSnapshot,
}));

const { pruneAndCleanupOrphans } = await import("../../src/debug-session/orphans.js");

// The sweep asks every locked recheck to leave the home while a backup of an invalid state remains.
const KEEP_WHILE_BACKUP = { keepWhileInvalidStateBackup: true };

function createSession(tempDir: string, overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    sessionId: "session-a",
    pid: process.pid,
    controllerPid: process.pid,
    tunnelPid: process.pid,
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
    cfHomeDir: join(tempDir, "session-a"),
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "ready",
    ...overrides,
  };
}

describe("orphan CF home cleanup", () => {
  let tempDir: string;

  beforeEach(async (): Promise<void> => {
    tempDir = await mkdtemp(join(tmpdir(), "cf-debugger-orphans-"));
    mocks.saptoolsDir.mockReturnValue(tempDir);
    mocks.readSessionSnapshot.mockResolvedValue([]);
  });

  it("removes an owned home that no record claims once it is no longer new", async (): Promise<void> => {
    // A prune killed between its state rewrite and its home deletion leaves such a home behind.
    const homesRoot = join(tempDir, "cf-debugger-homes-v2");
    const unclaimedOld = join(homesRoot, "unclaimed-old");
    const unclaimedFresh = join(homesRoot, "unclaimed-fresh");
    // A record of another host sharing ~/.saptools still claims its home: the full snapshot decides.
    const claimed = createSession(tempDir, {
      sessionId: "claimed-old",
      hostname: "another-host",
      cfHomeDir: join(homesRoot, "claimed-old"),
    });
    for (const home of [unclaimedOld, unclaimedFresh, claimed.cfHomeDir]) {
      await mkdir(join(home, ".cf"), { recursive: true });
    }
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1_000);
    // Entries named like a session but not a real directory are never removed, however old.
    const symlinked = join(homesRoot, "symlinked-old");
    const plainFile = join(homesRoot, "file-old");
    await symlink(unclaimedOld, symlinked);
    await writeFile(plainFile, "not a home", "utf8");
    await utimes(plainFile, elevenMinutesAgo, elevenMinutesAgo);
    await utimes(unclaimedOld, elevenMinutesAgo, elevenMinutesAgo);
    await utimes(claimed.cfHomeDir, elevenMinutesAgo, elevenMinutesAgo);
    mocks.isOwnedSessionCfHomeDir.mockReturnValue(true);
    // The pruned view lists local sessions only; the foreign record appears in the snapshot alone.
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });
    mocks.readSessionSnapshot.mockResolvedValue([claimed]);

    await pruneAndCleanupOrphans();

    // Only the old unclaimed home goes to doctor's locked recheck; a session writes its record
    // before its home, but a new unclaimed home may still be registering.
    // The sweep is opportunistic, so a busy lock costs it at most a second, for its own snapshot
    // read as well.
    expect(mocks.recheckAndRemoveOrphanHome.mock.calls).toEqual([
      ["unclaimed-old", unclaimedOld, { timeoutMs: 1_000 }, KEEP_WHILE_BACKUP],
    ]);
    expect(mocks.readSessionSnapshot).toHaveBeenCalledWith({ timeoutMs: 1_000 });
  });

  it("gives each locked recheck the caller's signal under a one-second cap and stops once it is aborted", async (): Promise<void> => {
    // start passes its startup deadline; a lock held elsewhere must not outlast it once per home.
    const homesRoot = join(tempDir, "cf-debugger-homes-v2");
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1_000);
    for (const name of ["unclaimed-a", "unclaimed-b"]) {
      await mkdir(join(homesRoot, name, ".cf"), { recursive: true });
      await utimes(join(homesRoot, name), elevenMinutesAgo, elevenMinutesAgo);
    }
    mocks.isOwnedSessionCfHomeDir.mockReturnValue(true);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });
    const deadline = new AbortController();
    const stateAccess = { signal: deadline.signal, timeoutMs: 1_234 };
    mocks.recheckAndRemoveOrphanHome.mockImplementation(async (): Promise<string> => {
      deadline.abort();
      return "skipped";
    });

    await pruneAndCleanupOrphans(stateAccess);

    const recheckAccess = { signal: deadline.signal, timeoutMs: 1_000 };
    expect(mocks.recheckAndRemoveOrphanHome.mock.calls).toEqual([
      ["unclaimed-a", join(homesRoot, "unclaimed-a"), recheckAccess, KEEP_WHILE_BACKUP],
    ]);
    expect(mocks.readSessionSnapshot).toHaveBeenCalledWith(recheckAccess);
  });

  it("ends the sweep when the state lock stays busy", async (): Promise<void> => {
    // A lock held elsewhere would cost every later home the same wait.
    const homesRoot = join(tempDir, "cf-debugger-homes-v2");
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1_000);
    for (const name of ["unclaimed-a", "unclaimed-b"]) {
      await mkdir(join(homesRoot, name, ".cf"), { recursive: true });
      await utimes(join(homesRoot, name), elevenMinutesAgo, elevenMinutesAgo);
    }
    mocks.isOwnedSessionCfHomeDir.mockReturnValue(true);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });
    mocks.recheckAndRemoveOrphanHome.mockRejectedValue(new Error("Timed out acquiring debugger state lock"));

    await pruneAndCleanupOrphans({ timeoutMs: 300 });

    // A caller's shorter wait is kept.
    expect(mocks.recheckAndRemoveOrphanHome.mock.calls).toEqual([
      ["unclaimed-a", join(homesRoot, "unclaimed-a"), { timeoutMs: 300 }, KEEP_WHILE_BACKUP],
    ]);
  });

  it("keeps sweeping past a home that is still claimed or cannot be deleted", async (): Promise<void> => {
    // Homes are tried in name order, so stopping at an undeletable one would strand the rest for good.
    const homesRoot = join(tempDir, "cf-debugger-homes-v2");
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1_000);
    const names = ["unclaimed-a", "unclaimed-b", "unclaimed-c", "unclaimed-d"];
    for (const name of names) {
      await mkdir(join(homesRoot, name, ".cf"), { recursive: true });
      await utimes(join(homesRoot, name), elevenMinutesAgo, elevenMinutesAgo);
    }
    mocks.isOwnedSessionCfHomeDir.mockReturnValue(true);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });
    // Every outcome other than a busy lock is followed by another home.
    mocks.recheckAndRemoveOrphanHome
      .mockResolvedValueOnce("removed")
      .mockResolvedValueOnce("skipped")
      .mockResolvedValueOnce("failed")
      .mockResolvedValueOnce("removed");

    await pruneAndCleanupOrphans();

    const tried: unknown[] = mocks.recheckAndRemoveOrphanHome.mock.calls.map(
      (call: readonly unknown[]): unknown => call[0],
    );
    expect(tried).toEqual(names);
  });

  it("leaves unclaimed homes to doctor while a backup of an invalid state remains", async (): Promise<void> => {
    // A repair dropped records it could not read; a restored backup would claim their homes again.
    const homesRoot = join(tempDir, "cf-debugger-homes-v2");
    const unclaimedOld = join(homesRoot, "unclaimed-old");
    await mkdir(join(unclaimedOld, ".cf"), { recursive: true });
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1_000);
    await utimes(unclaimedOld, elevenMinutesAgo, elevenMinutesAgo);
    await writeFile(
      join(tempDir, "cf-debugger-state-v2.json.corrupt-2026-01-01T00-00-00.000Z-backup"),
      "{",
      "utf8",
    );
    mocks.isOwnedSessionCfHomeDir.mockReturnValue(true);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });

    await pruneAndCleanupOrphans();

    expect(mocks.recheckAndRemoveOrphanHome).not.toHaveBeenCalled();
  });

  it("keeps the prune result when the unclaimed-home sweep fails", async (): Promise<void> => {
    // The sweep is opportunistic: a lock timeout or unreadable homes root must not fail list.
    const staleTemp = join(tempDir, "cf-debugger-state-v2.json.dead.tmp");
    await writeFile(staleTemp, "stale", "utf8");
    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    await utimes(staleTemp, oldTime, oldTime);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });
    mocks.readSessionSnapshot.mockRejectedValue(new Error("Timed out acquiring debugger state lock"));

    await expect(pruneAndCleanupOrphans()).resolves.toEqual({ sessions: [], removed: [] });

    await expect(access(staleTemp)).rejects.toMatchObject({ code: "ENOENT" });
  });

  afterEach(async (): Promise<void> => {
    vi.clearAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("removes the canonical home of a pruned local session", async (): Promise<void> => {
    const removed = createSession(tempDir);
    await mkdir(removed.cfHomeDir, { recursive: true });
    mocks.isOwnedSessionCfHomeDir.mockReturnValue(true);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [removed] });

    await expect(pruneAndCleanupOrphans()).resolves.toEqual({ sessions: [], removed: [removed] });

    await expect(access(removed.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps unowned and foreign-host homes", async (): Promise<void> => {
    const unowned = createSession(tempDir, { cfHomeDir: join(tempDir, "unowned") });
    const foreign = createSession(tempDir, {
      sessionId: "session-b",
      hostname: "another-host",
      cfHomeDir: join(tempDir, "foreign"),
    });
    await mkdir(unowned.cfHomeDir, { recursive: true });
    await mkdir(foreign.cfHomeDir, { recursive: true });
    mocks.isOwnedSessionCfHomeDir.mockImplementation(
      (_sessionId: string, candidate: string) => candidate === foreign.cfHomeDir,
    );
    mocks.readAndPruneActiveSessions.mockResolvedValue({
      sessions: [],
      removed: [unowned, foreign],
    });

    await pruneAndCleanupOrphans();

    await expect(access(unowned.cfHomeDir)).resolves.toBeUndefined();
    await expect(access(foreign.cfHomeDir)).resolves.toBeUndefined();
  });

  it("treats filesystem cleanup failures as best effort", async (): Promise<void> => {
    const removed = createSession(tempDir, { cfHomeDir: "\0invalid-path" });
    mocks.isOwnedSessionCfHomeDir.mockReturnValue(true);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [removed] });

    await expect(pruneAndCleanupOrphans()).resolves.toEqual({ sessions: [], removed: [removed] });
  });

  it("opportunistically removes only stale state temp files", async (): Promise<void> => {
    const stale = join(tempDir, "cf-debugger-state-v2.json.dead.tmp");
    // A lock publish killed between writing its pending file and linking it leaves one of these.
    const staleLockTemp = join(tempDir, "cf-debugger-state-v2.lock.dead-token.tmp");
    const recent = join(tempDir, "cf-debugger-state-v2.json.active.tmp");
    const unrelated = join(tempDir, "unrelated.tmp");
    await Promise.all([
      writeFile(stale, "stale", "utf8"),
      writeFile(staleLockTemp, "stale lock owner", "utf8"),
      writeFile(recent, "recent", "utf8"),
      writeFile(unrelated, "unrelated", "utf8"),
    ]);
    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    await utimes(stale, oldTime, oldTime);
    await utimes(staleLockTemp, oldTime, oldTime);
    mocks.readAndPruneActiveSessions.mockResolvedValue({ sessions: [], removed: [] });

    await pruneAndCleanupOrphans();

    await expect(access(stale)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(staleLockTemp)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(recent)).resolves.toBeUndefined();
    await expect(access(unrelated)).resolves.toBeUndefined();
  });
});
