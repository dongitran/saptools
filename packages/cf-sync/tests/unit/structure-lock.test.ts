import { spawn } from "node:child_process";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { hostname as getHostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSyncState } from "../../src/types.js";

const STALE_AGE_MS = 16 * 60 * 1000;
const FULL_SYNC_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const STATE_LOCK_TIMEOUT_MS = 10_000;
const LOCK_POLL_MS = 50;

let tempHome: string;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-structure-lock-test-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof NodeOs>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock("node:fs/promises");
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

function isoAgo(ageMs: number): string {
  return new Date(Date.now() - ageMs).toISOString();
}

function errnoError(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { code });
}

function requireDefined<T>(value: T | undefined, description: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${description}`);
  }
  return value;
}

function createRuntimeState(overrides: Partial<RuntimeSyncState>): RuntimeSyncState {
  const now = new Date().toISOString();
  return {
    syncId: "runtime-sync",
    status: "running",
    startedAt: now,
    updatedAt: now,
    requestedRegionKeys: ["ap10"],
    completedRegionKeys: [],
    structure: { syncedAt: now, regions: [] },
    ...overrides,
  };
}

function ownedLockContent(syncId: string, overrides: Readonly<Record<string, unknown>> = {}): string {
  return `${JSON.stringify({
    syncId,
    pid: process.pid,
    hostname: getHostname(),
    startedAt: new Date().toISOString(),
    ...overrides,
  })}\n`;
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeRuntimeState(state: RuntimeSyncState): Promise<void> {
  const { cfRuntimeStatePath } = await import("../../src/paths.js");
  await writeTextFile(cfRuntimeStatePath(), `${JSON.stringify(state, null, 2)}\n`);
}

async function writeSyncLock(content: string): Promise<void> {
  const { cfSyncLockPath } = await import("../../src/paths.js");
  await writeTextFile(cfSyncLockPath(), content);
}

async function readSyncLock(): Promise<unknown> {
  const { cfSyncLockPath } = await import("../../src/paths.js");
  const content: unknown = JSON.parse(await readFile(cfSyncLockPath(), "utf8"));
  return content;
}

async function findDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await new Promise<void>((resolve) => {
    child.once("close", () => {
      resolve();
    });
  });

  const pid = child.pid;
  if (pid === undefined) {
    throw new Error("Failed to capture the exited child PID");
  }

  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return pid;
    }
    throw error;
  }
  throw new Error(`PID ${pid.toString()} is unexpectedly still alive`);
}

// Yields to the event loop until the code under test has scheduled its next poll
// on the fake clock, so the test knows the first attempt already happened.
async function waitForPendingTimer(): Promise<void> {
  const giveUpAt = performance.now() + 5_000;
  while (vi.getTimerCount() === 0) {
    if (performance.now() > giveUpAt) {
      throw new Error("Expected the polling loop to schedule its next attempt");
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

describe("tryAcquireSyncLock recovery", () => {
  it("leaves a lock held on another host in place even when it looks stale", async () => {
    const { cfSyncLockPath } = await import("../../src/paths.js");
    const { readSyncHistory, tryAcquireSyncLock } = await import("../../src/structure.js");
    const lockContent = ownedLockContent("remote-sync", {
      hostname: "remote-host.invalid",
      startedAt: isoAgo(STALE_AGE_MS),
    });
    await writeSyncLock(lockContent);

    await expect(tryAcquireSyncLock("local-sync")).resolves.toBeUndefined();
    await expect(readFile(cfSyncLockPath(), "utf8")).resolves.toBe(lockContent);
    await expect(readSyncHistory()).resolves.toEqual([]);
  });

  it("takes over a lock left by a dead process and fails its unfinished runtime state", async () => {
    const deadPid = await findDeadPid();
    const { readRuntimeState, readSyncHistory, releaseSyncLock, tryAcquireSyncLock } = await import(
      "../../src/structure.js"
    );
    await writeRuntimeState(createRuntimeState({ syncId: "crashed-sync" }));
    await writeSyncLock(ownedLockContent("crashed-sync", { pid: deadPid }));

    const handle = requireDefined(await tryAcquireSyncLock("fresh-sync"), "the recovered sync lock");

    await expect(readSyncLock()).resolves.toMatchObject({ syncId: "fresh-sync", pid: process.pid });
    await expect(readRuntimeState()).resolves.toMatchObject({
      syncId: "crashed-sync",
      status: "failed",
      error: "sync process exited without finishing",
    });
    await expect(readSyncHistory()).resolves.toEqual([
      expect.objectContaining({
        syncId: "fresh-sync",
        event: "sync_lock_recovered",
        reason: "dead-pid",
        lockSyncId: "crashed-sync",
      }),
    ]);
    await releaseSyncLock(handle);
  });

  it("takes over a live-process lock without runtime state once its start time is stale", async () => {
    const { readRuntimeState, readSyncHistory, releaseSyncLock, tryAcquireSyncLock } = await import(
      "../../src/structure.js"
    );
    await writeSyncLock(ownedLockContent("orphan-sync", { startedAt: isoAgo(STALE_AGE_MS) }));

    const handle = requireDefined(await tryAcquireSyncLock("fresh-sync"), "the recovered sync lock");

    await expect(readRuntimeState()).resolves.toBeUndefined();
    await expect(readSyncHistory()).resolves.toEqual([
      expect.objectContaining({ reason: "missing-runtime", lockSyncId: "orphan-sync" }),
    ]);
    await releaseSyncLock(handle);
  });

  it("keeps a live-process lock without runtime state while its start time is recent", async () => {
    const { cfSyncLockPath } = await import("../../src/paths.js");
    const { tryAcquireSyncLock } = await import("../../src/structure.js");
    const lockContent = ownedLockContent("starting-sync");
    await writeSyncLock(lockContent);

    await expect(tryAcquireSyncLock("contender-sync")).resolves.toBeUndefined();
    await expect(readFile(cfSyncLockPath(), "utf8")).resolves.toBe(lockContent);
  });

  it("treats a running runtime state with an unparseable update time as stale", async () => {
    const { readRuntimeState, readSyncHistory, releaseSyncLock, tryAcquireSyncLock } = await import(
      "../../src/structure.js"
    );
    await writeRuntimeState(createRuntimeState({ syncId: "garbled-sync", updatedAt: "not-a-timestamp" }));
    await writeSyncLock(ownedLockContent("garbled-sync"));

    const handle = requireDefined(await tryAcquireSyncLock("fresh-sync"), "the recovered sync lock");

    await expect(readRuntimeState()).resolves.toMatchObject({ syncId: "garbled-sync", status: "failed" });
    await expect(readSyncHistory()).resolves.toEqual([
      expect.objectContaining({ reason: "stale-runtime", lockSyncId: "garbled-sync" }),
    ]);
    await releaseSyncLock(handle);
  });

  it("takes over a stale lock whose runtime state belongs to an earlier finished sync", async () => {
    const { readRuntimeState, readSyncHistory, releaseSyncLock, tryAcquireSyncLock } = await import(
      "../../src/structure.js"
    );
    const finished = createRuntimeState({
      syncId: "earlier-sync",
      status: "completed",
      finishedAt: new Date().toISOString(),
    });
    await writeRuntimeState(finished);
    await writeSyncLock(ownedLockContent("stuck-sync", { startedAt: isoAgo(STALE_AGE_MS) }));

    const handle = requireDefined(await tryAcquireSyncLock("fresh-sync"), "the recovered sync lock");

    await expect(readRuntimeState()).resolves.toEqual(finished);
    await expect(readSyncHistory()).resolves.toEqual([
      expect.objectContaining({ reason: "stale-runtime", lockSyncId: "stuck-sync" }),
    ]);
    await releaseSyncLock(handle);
  });

  it("keeps a lock while the runtime state of a different sync is still fresh", async () => {
    const { readRuntimeState, tryAcquireSyncLock } = await import("../../src/structure.js");
    await writeRuntimeState(createRuntimeState({ syncId: "active-sync" }));
    await writeSyncLock(ownedLockContent("older-lock-sync", { startedAt: isoAgo(STALE_AGE_MS) }));

    await expect(tryAcquireSyncLock("contender-sync")).resolves.toBeUndefined();
    await expect(readRuntimeState()).resolves.toMatchObject({ syncId: "active-sync", status: "running" });
  });

  it("drops the lock of a sync that already settled without failing its runtime state", async () => {
    const { readRuntimeState, readSyncHistory, releaseSyncLock, tryAcquireSyncLock } = await import(
      "../../src/structure.js"
    );
    const settled = createRuntimeState({
      syncId: "settled-sync",
      status: "completed",
      finishedAt: new Date().toISOString(),
    });
    await writeRuntimeState(settled);
    await writeSyncLock(ownedLockContent("settled-sync"));

    const handle = requireDefined(await tryAcquireSyncLock("next-sync"), "the recovered sync lock");

    await expect(readRuntimeState()).resolves.toEqual(settled);
    await expect(readSyncHistory()).resolves.toEqual([
      expect.objectContaining({ syncId: "next-sync", reason: "settled-runtime", lockSyncId: "settled-sync" }),
    ]);
    await releaseSyncLock(handle);
  });

  it("treats a lock owner that cannot be signalled as a live process", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw errnoError("EPERM", "kill EPERM");
    });
    const { readRuntimeState, tryAcquireSyncLock } = await import("../../src/structure.js");
    await writeRuntimeState(createRuntimeState({ syncId: "other-user-sync" }));
    await writeSyncLock(ownedLockContent("other-user-sync", { pid: 424_242 }));

    await expect(tryAcquireSyncLock("contender-sync")).resolves.toBeUndefined();
    expect(kill).toHaveBeenCalledWith(424_242, 0);
    await expect(readRuntimeState()).resolves.toMatchObject({ syncId: "other-user-sync", status: "running" });
  });

  it("takes over a lock without a sync id when no runtime state exists", async () => {
    const { readSyncHistory, releaseSyncLock, tryAcquireSyncLock } = await import("../../src/structure.js");
    await writeSyncLock(`${JSON.stringify({ pid: 424_242 })}\n`);

    const handle = requireDefined(await tryAcquireSyncLock("fresh-sync"), "the recovered sync lock");

    const history = await readSyncHistory();
    expect(history).toEqual([
      expect.objectContaining({
        syncId: "fresh-sync",
        event: "sync_lock_recovered",
        reason: "invalid-format-stale-runtime",
      }),
    ]);
    expect(history[0]).not.toHaveProperty("lockSyncId");
    await releaseSyncLock(handle);
  });

  it("takes over an unreadable lock and fails the stale running runtime state", async () => {
    const { readRuntimeState, readSyncHistory, releaseSyncLock, tryAcquireSyncLock } = await import(
      "../../src/structure.js"
    );
    await writeRuntimeState(createRuntimeState({ syncId: "stuck-sync", updatedAt: isoAgo(STALE_AGE_MS) }));
    await writeSyncLock("not-json\n");

    const handle = requireDefined(await tryAcquireSyncLock("fresh-sync"), "the recovered sync lock");

    await expect(readRuntimeState()).resolves.toMatchObject({
      syncId: "stuck-sync",
      status: "failed",
      error: "sync process exited without finishing",
    });
    await expect(readSyncHistory()).resolves.toEqual([
      expect.objectContaining({ reason: "invalid-format-stale-runtime", lockSyncId: "stuck-sync" }),
    ]);
    await releaseSyncLock(handle);
  });

  it("reports the lock as busy when it disappears before it can be read", async () => {
    const { cfSyncLockPath } = await import("../../src/paths.js");
    const { tryAcquireSyncLock } = await import("../../src/structure.js");
    await mkdir(dirname(cfSyncLockPath()), { recursive: true });
    // A dangling symlink makes the exclusive create fail with EEXIST and the read that
    // follows fail with ENOENT, which is what a lock released between the two steps does.
    await symlink(join(tempHome, "released.lock"), cfSyncLockPath());

    await expect(tryAcquireSyncLock("contender-sync")).resolves.toBeUndefined();
  });

  it("surfaces lock read errors other than a missing file", async () => {
    const { cfSyncLockPath } = await import("../../src/paths.js");
    const { tryAcquireSyncLock } = await import("../../src/structure.js");
    await mkdir(cfSyncLockPath(), { recursive: true });

    await expect(tryAcquireSyncLock("contender-sync")).rejects.toThrow(/EISDIR/);
  });
});

describe("releaseSyncLock", () => {
  it("tolerates a lock file that was already removed", async () => {
    const { cfSyncLockPath } = await import("../../src/paths.js");
    const { releaseSyncLock, tryAcquireSyncLock } = await import("../../src/structure.js");
    const handle = requireDefined(await tryAcquireSyncLock("owner-sync"), "the sync lock");
    await unlink(cfSyncLockPath());

    await expect(releaseSyncLock(handle)).resolves.toBeUndefined();
  });

  it("surfaces errors other than a missing lock file", async () => {
    const { cfSyncLockPath } = await import("../../src/paths.js");
    const { releaseSyncLock, tryAcquireSyncLock } = await import("../../src/structure.js");
    const handle = requireDefined(await tryAcquireSyncLock("owner-sync"), "the sync lock");
    await unlink(cfSyncLockPath());
    await mkdir(cfSyncLockPath());

    await expect(releaseSyncLock(handle)).rejects.toThrow(/EISDIR|EPERM/);
  });
});

describe("state lock contention", () => {
  it("waits for another holder to release the state lock before appending history", async () => {
    const { cfStateLockPath } = await import("../../src/paths.js");
    const { appendSyncHistory, readSyncHistory } = await import("../../src/structure.js");
    await writeTextFile(cfStateLockPath(), "");
    vi.useFakeTimers({ toFake: ["setTimeout"] });

    const appended = appendSyncHistory({ syncId: "queued-sync", event: "sync_requested" });
    await waitForPendingTimer();
    await expect(readSyncHistory()).resolves.toEqual([]);

    await unlink(cfStateLockPath());
    await vi.advanceTimersByTimeAsync(LOCK_POLL_MS);

    await expect(appended).resolves.toMatchObject({ syncId: "queued-sync", event: "sync_requested" });
    await expect(readSyncHistory()).resolves.toEqual([
      expect.objectContaining({ syncId: "queued-sync", event: "sync_requested" }),
    ]);
  });

  it("gives up on the state lock once its timeout has passed", async () => {
    const { cfStateLockPath } = await import("../../src/paths.js");
    const { appendSyncHistory, readSyncHistory } = await import("../../src/structure.js");
    await writeTextFile(cfStateLockPath(), "");
    vi.setSystemTime(new Date());
    const startedAt = Date.now();

    const appended = appendSyncHistory({ syncId: "blocked-sync", event: "sync_requested" });
    vi.setSystemTime(startedAt + STATE_LOCK_TIMEOUT_MS + 1);

    await expect(appended).rejects.toThrow(`Timed out acquiring file lock at ${cfStateLockPath()}`);
    await expect(readSyncHistory()).resolves.toEqual([]);
  });
});

describe("waitForRuntimeStateToSettle", () => {
  it("keeps polling until the active sync settles", async () => {
    const { waitForRuntimeStateToSettle } = await import("../../src/structure.js");
    await writeRuntimeState(createRuntimeState({ syncId: "active-sync" }));
    vi.useFakeTimers({ toFake: ["setTimeout"] });

    const settled = waitForRuntimeStateToSettle();
    await waitForPendingTimer();
    const completed = createRuntimeState({
      syncId: "active-sync",
      status: "completed",
      finishedAt: new Date().toISOString(),
    });
    await writeRuntimeState(completed);
    await vi.advanceTimersByTimeAsync(LOCK_POLL_MS);

    await expect(settled).resolves.toEqual(completed);
  });

  it("gives up waiting for a sync that never settles", async () => {
    const { waitForRuntimeStateToSettle } = await import("../../src/structure.js");
    await writeRuntimeState(createRuntimeState({ syncId: "hung-sync" }));
    vi.setSystemTime(new Date());
    const startedAt = Date.now();

    const settled = waitForRuntimeStateToSettle();
    vi.setSystemTime(startedAt + FULL_SYNC_WAIT_TIMEOUT_MS + 1);

    await expect(settled).rejects.toThrow("Timed out waiting for the active CF sync to finish");
  });
});

describe("unexpected lock file errors", () => {
  function mockFailingOpen(): ReturnType<typeof vi.fn> {
    const open = vi.fn().mockRejectedValue(errnoError("EACCES", "EACCES: permission denied, open"));
    vi.doMock("node:fs/promises", async () => {
      const actual = await vi.importActual<typeof NodeFsPromises>("node:fs/promises");
      return { ...actual, open };
    });
    return open;
  }

  it("fails fast when the sync lock cannot be created", async () => {
    const open = mockFailingOpen();
    const { readSyncHistory, tryAcquireSyncLock } = await import("../../src/structure.js");

    await expect(tryAcquireSyncLock("blocked-sync")).rejects.toThrow("permission denied");
    expect(open).toHaveBeenCalledTimes(1);
    await expect(readSyncHistory()).resolves.toEqual([]);
  });

  it("fails fast when the state lock cannot be created", async () => {
    const open = mockFailingOpen();
    const { appendSyncHistory, readSyncHistory } = await import("../../src/structure.js");

    await expect(appendSyncHistory({ syncId: "blocked-sync", event: "sync_requested" })).rejects.toThrow(
      "permission denied",
    );
    expect(open).toHaveBeenCalledTimes(1);
    await expect(readSyncHistory()).resolves.toEqual([]);
  });
});
