import { existsSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Mock, MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSyncState } from "../../src/types.js";

let tempHome: string;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-sync-orchestration-test-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof NodeOs>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock("../../src/cf/index.js");
  vi.doUnmock("node:fs/promises");
  vi.doUnmock("ora");
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

interface FakeSpinner {
  text: string;
  readonly start: () => FakeSpinner;
  readonly succeed: Mock;
}

function mockCfCli(overrides: Readonly<Record<string, Mock>> = {}): void {
  vi.doMock("../../src/cf/index.js", () => ({
    cfApi: vi.fn().mockResolvedValue(undefined),
    cfAuth: vi.fn().mockResolvedValue(undefined),
    cfOrgs: vi.fn().mockResolvedValue([]),
    cfTargetOrg: vi.fn().mockResolvedValue(undefined),
    cfTargetSpace: vi.fn().mockResolvedValue(undefined),
    cfSpaces: vi.fn().mockResolvedValue([]),
    cfAppDetails: vi.fn().mockResolvedValue([]),
    ...overrides,
  }));
}

function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: () => resolvePromise?.(),
  };
}

function captureStdout(): MockInstance<typeof process.stdout.write> {
  return vi.spyOn(process.stdout, "write").mockImplementation(() => true);
}

function cfSyncLines(stdout: MockInstance<typeof process.stdout.write>): readonly string[] {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.startsWith("[cf-sync]"));
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

describe("runSync orchestration", () => {
  it("prints progress to stdout in verbose mode", async () => {
    const stdout = captureStdout();
    mockCfCli({
      cfOrgs: vi.fn().mockResolvedValue(["org-a"]),
      cfSpaces: vi.fn().mockResolvedValue(["dev"]),
      cfAppDetails: vi.fn().mockResolvedValue([{ name: "app-1" }]),
    });
    const { runSync } = await import("../../src/sync.js");

    await runSync({ email: "e", password: "p", verbose: true, onlyRegions: ["ap10"] });

    expect(cfSyncLines(stdout)).toEqual([
      "[cf-sync] Authenticating ap10...\n",
      "[cf-sync] ap10: 1 org(s)\n",
      "[cf-sync] ap10 • org-a/dev: 1 apps\n",
    ]);
  });

  it("reports an owned sync through the interactive spinner", async () => {
    const spinner: FakeSpinner = { text: "", start: () => spinner, succeed: vi.fn() };
    const createSpinner = vi.fn(() => spinner);
    vi.doMock("ora", () => ({ default: createSpinner }));
    mockCfCli();
    const { runSync } = await import("../../src/sync.js");

    await runSync({ email: "e", password: "p", interactive: true, onlyRegions: ["ap10"] });

    expect(createSpinner).toHaveBeenCalledWith("Starting CF sync...");
    expect(spinner.text).toBe("ap10: 0 org(s)");
    expect(spinner.succeed).toHaveBeenCalledWith("Sync done - 1 completed region(s)");
  });

  it("records a failed runtime state and releases the lock when the sync crashes", async () => {
    vi.doMock("node:fs/promises", async () => {
      const actual = await vi.importActual<typeof NodeFsPromises>("node:fs/promises");
      return { ...actual, mkdtemp: vi.fn().mockRejectedValue(new Error("no temp dir")) };
    });
    mockCfCli();
    const { cfSyncLockPath } = await import("../../src/paths.js");
    const { runSync } = await import("../../src/sync.js");
    const { readRuntimeState, readStructure, readSyncHistory } = await import("../../src/structure.js");

    await expect(runSync({ email: "e", password: "p", onlyRegions: ["ap10"] })).rejects.toThrow("no temp dir");

    await expect(readRuntimeState()).resolves.toMatchObject({
      status: "failed",
      error: "no temp dir",
      finishedAt: expect.any(String),
    });
    await expect(readStructure()).resolves.toBeUndefined();
    expect(existsSync(cfSyncLockPath())).toBe(false);
    const history = await readSyncHistory();
    expect(history).toContainEqual(
      expect.objectContaining({ event: "sync_failed", status: "failed", error: "no temp dir" }),
    );
    const events = history.map((entry) => entry.event);
    expect(events.indexOf("sync_failed")).toBeLessThan(events.indexOf("sync_lock_released"));
  });

  it("skips a region that an on-demand refresh already merged into the running sync", async () => {
    const reachedFirstRegion = createDeferred();
    const releaseFirstRegion = createDeferred();
    const cfApi = vi.fn().mockResolvedValue(undefined);
    const cfOrgs = vi
      .fn()
      .mockImplementationOnce(async () => {
        reachedFirstRegion.resolve();
        await releaseFirstRegion.promise;
        return ["org-ap"];
      })
      .mockResolvedValue(["org-eu"]);
    mockCfCli({ cfApi, cfOrgs });
    const { getRegionView, runSync } = await import("../../src/sync.js");
    const { readSyncHistory } = await import("../../src/structure.js");

    const fullSync = runSync({ email: "e", password: "p", onlyRegions: ["ap10", "eu10"] });
    await reachedFirstRegion.promise;
    const hydrated = await getRegionView({ regionKey: "eu10", email: "e", password: "p" });
    releaseFirstRegion.resolve();
    const result = await fullSync;

    expect(hydrated).toMatchObject({ source: "fresh", region: { key: "eu10", orgs: [{ name: "org-eu" }] } });
    expect(result.structure.regions.map((region) => region.key)).toEqual(["ap10", "eu10"]);
    expect(result.structure.regions[1]?.orgs).toEqual([{ name: "org-eu", spaces: [] }]);
    expect(cfApi).toHaveBeenCalledTimes(2);
    expect(cfApi).toHaveBeenNthCalledWith(1, "https://api.cf.ap10.hana.ondemand.com", expect.anything());
    expect(cfApi).toHaveBeenNthCalledWith(2, "https://api.cf.eu10.hana.ondemand.com", expect.anything());
    await expect(readSyncHistory()).resolves.toContainEqual(
      expect.objectContaining({ event: "region_skipped_existing", regionKey: "eu10" }),
    );
  });

  it("reports a failed active sync without a reason when it recorded no error", async () => {
    mockCfCli();
    const { cfRuntimeStatePath, cfSyncLockPath } = await import("../../src/paths.js");
    const failedState: RuntimeSyncState = {
      syncId: "external-failed-sync",
      status: "failed",
      startedAt: "2026-04-18T00:00:00.000Z",
      updatedAt: "2026-04-18T00:00:02.000Z",
      finishedAt: "2026-04-18T00:00:02.000Z",
      requestedRegionKeys: ["ap10"],
      completedRegionKeys: [],
      structure: { syncedAt: "2026-04-18T00:00:02.000Z", regions: [] },
    };
    await writeTextFile(cfRuntimeStatePath(), `${JSON.stringify(failedState, null, 2)}\n`);
    await writeTextFile(cfSyncLockPath(), "locked\n");
    const { runSync } = await import("../../src/sync.js");

    await expect(runSync({ email: "e", password: "p", onlyRegions: ["ap10"] })).rejects.toThrow(
      /^The active CF sync failed$/,
    );
  });
});

describe("targeted refresh orchestration", () => {
  it("returns the cached region view without contacting CF when refreshIfMissing is false", async () => {
    const cfApi = vi.fn();
    mockCfCli({ cfApi });
    const { getRegionView } = await import("../../src/sync.js");

    await expect(
      getRegionView({ regionKey: "eu10", email: "e", password: "p", refreshIfMissing: false }),
    ).resolves.toBeUndefined();
    expect(cfApi).not.toHaveBeenCalled();
  });

  it("prints org list refresh progress in verbose mode", async () => {
    const stdout = captureStdout();
    mockCfCli({ cfOrgs: vi.fn().mockResolvedValue(["org-a"]) });
    const { syncRegionOrgs } = await import("../../src/sync.js");

    await expect(
      syncRegionOrgs({ regionKey: "ap10", email: "e", password: "p", verbose: true }),
    ).resolves.toMatchObject({ orgNames: ["org-a"] });
    expect(cfSyncLines(stdout)).toEqual(["[cf-sync] Refreshing ap10 org list...\n"]);
  });
});
