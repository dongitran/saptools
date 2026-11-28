import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { hostname as getHostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeDbSyncState } from "../../src/types.js";

const STALE_AGE_MS = 16 * 60 * 1000;
const DB_SYNC_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const ORDERS_SELECTOR = "ap10/org-alpha/dev/orders-srv";

let tempHome: string;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-db-store-lock-test-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof NodeOs>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

function isoAgo(ageMs: number): string {
  return new Date(Date.now() - ageMs).toISOString();
}

function requireDefined<T>(value: T | undefined, description: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${description}`);
  }
  return value;
}

function createDbRuntimeState(overrides: Partial<RuntimeDbSyncState>): RuntimeDbSyncState {
  const now = new Date().toISOString();
  return {
    syncId: "db-runtime-sync",
    status: "running",
    startedAt: now,
    updatedAt: now,
    requestedTargets: [ORDERS_SELECTOR],
    completedTargets: [],
    snapshot: { version: 1, syncedAt: now, entries: [] },
    ...overrides,
  };
}

function legacyLockContent(syncId: string): string {
  return `${JSON.stringify({ syncId, startedAt: isoAgo(STALE_AGE_MS) })}\n`;
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeDbRuntimeState(state: RuntimeDbSyncState): Promise<void> {
  const { cfDbRuntimeStatePath } = await import("../../src/paths.js");
  await writeTextFile(cfDbRuntimeStatePath(), `${JSON.stringify(state, null, 2)}\n`);
}

async function writeDbSyncLock(content: string): Promise<void> {
  const { cfDbSyncLockPath } = await import("../../src/paths.js");
  await writeTextFile(cfDbSyncLockPath(), content);
}

describe("tryAcquireDbSyncLock recovery", () => {
  it("leaves a DB lock held on another host in place", async () => {
    const { cfDbSyncLockPath } = await import("../../src/paths.js");
    const { readDbSyncHistory, tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    const lockContent = `${JSON.stringify({
      syncId: "remote-db-sync",
      pid: process.pid,
      hostname: "remote-host.invalid",
      startedAt: isoAgo(STALE_AGE_MS),
    })}\n`;
    await writeDbSyncLock(lockContent);

    await expect(tryAcquireDbSyncLock("local-db-sync")).resolves.toBeUndefined();
    await expect(readFile(cfDbSyncLockPath(), "utf8")).resolves.toBe(lockContent);
    await expect(readDbSyncHistory()).resolves.toEqual([]);
  });

  it("treats a DB lock owner that cannot be signalled as a live process", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    const { tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    await writeDbSyncLock(
      `${JSON.stringify({
        syncId: "other-user-db-sync",
        pid: 424_242,
        hostname: getHostname(),
        startedAt: isoAgo(STALE_AGE_MS),
      })}\n`,
    );

    await expect(tryAcquireDbSyncLock("contender-db-sync")).resolves.toBeUndefined();
    expect(kill).toHaveBeenCalledWith(424_242, 0);
  });

  it("keeps a legacy DB lock while its runtime state is fresh", async () => {
    const { cfDbSyncLockPath } = await import("../../src/paths.js");
    const { readDbRuntimeState, tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    await writeDbRuntimeState(createDbRuntimeState({ syncId: "legacy-db-sync" }));
    const lockContent = legacyLockContent("legacy-db-sync");
    await writeDbSyncLock(lockContent);

    await expect(tryAcquireDbSyncLock("contender-db-sync")).resolves.toBeUndefined();
    await expect(readFile(cfDbSyncLockPath(), "utf8")).resolves.toBe(lockContent);
    await expect(readDbRuntimeState()).resolves.toMatchObject({ syncId: "legacy-db-sync", status: "running" });
  });

  it("takes over a legacy DB lock that no longer matches the running runtime state", async () => {
    const { readDbRuntimeState, readDbSyncHistory, releaseDbSyncLock, tryAcquireDbSyncLock } = await import(
      "../../src/db-store.js"
    );
    const unrelatedRuntime = createDbRuntimeState({ syncId: "unrelated-db-sync" });
    await writeDbRuntimeState(unrelatedRuntime);
    await writeDbSyncLock(legacyLockContent("legacy-db-sync"));

    const handle = requireDefined(await tryAcquireDbSyncLock("fresh-db-sync"), "the recovered DB sync lock");

    await expect(readDbRuntimeState()).resolves.toEqual(unrelatedRuntime);
    await expect(readDbSyncHistory()).resolves.toEqual([
      expect.objectContaining({
        syncId: "fresh-db-sync",
        reason: "legacy-format-stale-runtime",
        lockSyncId: "legacy-db-sync",
      }),
    ]);
    await releaseDbSyncLock(handle);
  });

  it("treats a running DB runtime state with an unparseable update time as stale", async () => {
    const { readDbRuntimeState, releaseDbSyncLock, tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    await writeDbRuntimeState(createDbRuntimeState({ syncId: "garbled-db-sync", updatedAt: "not-a-timestamp" }));
    await writeDbSyncLock(legacyLockContent("garbled-db-sync"));

    const handle = requireDefined(await tryAcquireDbSyncLock("fresh-db-sync"), "the recovered DB sync lock");

    await expect(readDbRuntimeState()).resolves.toMatchObject({
      syncId: "garbled-db-sync",
      status: "failed",
      error: "DB sync process exited without finishing",
    });
    await releaseDbSyncLock(handle);
  });

  it("takes over an unreadable DB lock and fails the stale running runtime state", async () => {
    const { readDbRuntimeState, readDbSyncHistory, releaseDbSyncLock, tryAcquireDbSyncLock } = await import(
      "../../src/db-store.js"
    );
    await writeDbRuntimeState(createDbRuntimeState({ syncId: "stuck-db-sync", updatedAt: isoAgo(STALE_AGE_MS) }));
    await writeDbSyncLock("not-json\n");

    const handle = requireDefined(await tryAcquireDbSyncLock("fresh-db-sync"), "the recovered DB sync lock");

    await expect(readDbRuntimeState()).resolves.toMatchObject({
      syncId: "stuck-db-sync",
      status: "failed",
      error: "DB sync process exited without finishing",
    });
    await expect(readDbSyncHistory()).resolves.toEqual([
      expect.objectContaining({ reason: "invalid-format-stale-runtime", lockSyncId: "stuck-db-sync" }),
    ]);
    await releaseDbSyncLock(handle);
  });

  it("takes over a DB lock without a sync id when no runtime state exists", async () => {
    const { readDbRuntimeState, readDbSyncHistory, releaseDbSyncLock, tryAcquireDbSyncLock } = await import(
      "../../src/db-store.js"
    );
    await writeDbSyncLock(`${JSON.stringify({ pid: 424_242 })}\n`);

    const handle = requireDefined(await tryAcquireDbSyncLock("fresh-db-sync"), "the recovered DB sync lock");

    await expect(readDbRuntimeState()).resolves.toBeUndefined();
    const history = await readDbSyncHistory();
    expect(history).toEqual([
      expect.objectContaining({
        syncId: "fresh-db-sync",
        event: "db_sync_lock_recovered",
        reason: "invalid-format-stale-runtime",
      }),
    ]);
    expect(history[0]).not.toHaveProperty("lockSyncId");
    await releaseDbSyncLock(handle);
  });

  it("reports the DB lock as busy when it disappears before it can be read", async () => {
    const { cfDbSyncLockPath } = await import("../../src/paths.js");
    const { tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    await mkdir(dirname(cfDbSyncLockPath()), { recursive: true });
    // A dangling symlink makes the exclusive create fail with EEXIST and the read that
    // follows fail with ENOENT, which is what a lock released between the two steps does.
    await symlink(join(tempHome, "released.lock"), cfDbSyncLockPath());

    await expect(tryAcquireDbSyncLock("contender-db-sync")).resolves.toBeUndefined();
  });

  it("surfaces DB lock read errors other than a missing file", async () => {
    const { cfDbSyncLockPath } = await import("../../src/paths.js");
    const { tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    await mkdir(cfDbSyncLockPath(), { recursive: true });

    await expect(tryAcquireDbSyncLock("contender-db-sync")).rejects.toThrow(/EISDIR/);
  });
});

describe("DB lock waits and release", () => {
  it("tolerates a DB sync lock file that was already removed", async () => {
    const { cfDbSyncLockPath } = await import("../../src/paths.js");
    const { releaseDbSyncLock, tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    const handle = requireDefined(await tryAcquireDbSyncLock("owner-db-sync"), "the DB sync lock");
    await unlink(cfDbSyncLockPath());

    await expect(releaseDbSyncLock(handle)).resolves.toBeUndefined();
  });

  it("surfaces errors other than a missing DB sync lock file on release", async () => {
    const { cfDbSyncLockPath } = await import("../../src/paths.js");
    const { releaseDbSyncLock, tryAcquireDbSyncLock } = await import("../../src/db-store.js");
    const handle = requireDefined(await tryAcquireDbSyncLock("owner-db-sync"), "the DB sync lock");
    await unlink(cfDbSyncLockPath());
    await mkdir(cfDbSyncLockPath());

    await expect(releaseDbSyncLock(handle)).rejects.toThrow(/EISDIR|EPERM/);
  });

  it("gives up waiting for a DB sync that never settles", async () => {
    const { waitForDbRuntimeStateToSettle } = await import("../../src/db-store.js");
    await writeDbRuntimeState(createDbRuntimeState({ syncId: "hung-db-sync" }));
    vi.setSystemTime(new Date());
    const startedAt = Date.now();

    const settled = waitForDbRuntimeStateToSettle();
    vi.setSystemTime(startedAt + DB_SYNC_WAIT_TIMEOUT_MS + 1);

    await expect(settled).rejects.toThrow("Timed out waiting for the active DB sync to finish");
  });
});
