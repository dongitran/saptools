import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CfStructure, RuntimeSyncState } from "../../src/types.js";

const TARGETED_REFRESH_LOCK_TIMEOUT_MS = 15 * 60 * 1000;
const FINISHED_AT = "2026-04-18T00:00:10.000Z";

let tempHome: string;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-space-sync-store-test-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof NodeOs>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

function settledStructure(): CfStructure {
  return {
    syncedAt: FINISHED_AT,
    regions: [
      {
        key: "ap10",
        label: "ap10 region",
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        accessible: true,
        orgs: [{ name: "org-alpha", spaces: [{ name: "dev", apps: [{ name: "old-app" }] }] }],
      },
    ],
  };
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeSettledTopology(): Promise<void> {
  const { cfRuntimeStatePath } = await import("../../src/paths.js");
  const { writeStructure } = await import("../../src/structure.js");
  const runtimeState: RuntimeSyncState = {
    syncId: "finished-sync",
    status: "completed",
    startedAt: "2026-04-18T00:00:00.000Z",
    updatedAt: FINISHED_AT,
    finishedAt: FINISHED_AT,
    requestedRegionKeys: ["ap10"],
    completedRegionKeys: ["ap10"],
    structure: settledStructure(),
  };
  await writeStructure(settledStructure());
  await writeTextFile(cfRuntimeStatePath(), `${JSON.stringify(runtimeState, null, 2)}\n`);
}

async function readBothStructures(): Promise<readonly (CfStructure | undefined)[]> {
  const { readRuntimeState, readStructure } = await import("../../src/structure.js");
  return [(await readRuntimeState())?.structure, await readStructure()];
}

describe("targeted refreshes after a settled sync", () => {
  it("writes a refreshed space into both the runtime and the stable structure", async () => {
    const { getRegion } = await import("../../src/regions.js");
    const { persistSpace } = await import("../../src/space-sync-store.js");
    await writeSettledTopology();

    const result = await persistSpace(getRegion("ap10"), "org-alpha", {
      name: "dev",
      apps: [{ name: "fresh-app" }],
    });

    expect(result.space).toEqual({ name: "dev", apps: [{ name: "fresh-app" }] });
    expect(result.metadata).toMatchObject({ syncId: "finished-sync", status: "completed" });
    for (const structure of await readBothStructures()) {
      expect(structure?.regions[0]?.orgs).toEqual([
        { name: "org-alpha", spaces: [{ name: "dev", apps: [{ name: "fresh-app" }] }] },
      ]);
    }
  });

  it("writes a refreshed org into both the runtime and the stable structure", async () => {
    const { getRegion } = await import("../../src/regions.js");
    const { persistOrg } = await import("../../src/space-sync-store.js");
    await writeSettledTopology();

    const result = await persistOrg(getRegion("ap10"), {
      name: "org-alpha",
      spaces: [{ name: "qa", apps: [{ name: "qa-app" }] }],
    });

    expect(result.org).toEqual({ name: "org-alpha", spaces: [{ name: "qa", apps: [{ name: "qa-app" }] }] });
    expect(result.metadata).toMatchObject({ syncId: "finished-sync", status: "completed" });
    for (const structure of await readBothStructures()) {
      expect(structure?.regions[0]?.orgs).toEqual([
        { name: "org-alpha", spaces: [{ name: "qa", apps: [{ name: "qa-app" }] }] },
      ]);
    }
  });

  it("writes a refreshed org list into both the runtime and the stable structure", async () => {
    const { getRegion } = await import("../../src/regions.js");
    const { persistRegionOrgs } = await import("../../src/space-sync-store.js");
    await writeSettledTopology();

    const result = await persistRegionOrgs(getRegion("ap10"), ["org-alpha", "org-new"]);

    expect(result.orgNames).toEqual(["org-alpha", "org-new"]);
    expect(result.metadata).toMatchObject({ syncId: "finished-sync", status: "completed" });
    for (const structure of await readBothStructures()) {
      expect(structure?.regions[0]?.orgs).toEqual([
        { name: "org-alpha", spaces: [{ name: "dev", apps: [{ name: "old-app" }] }] },
        { name: "org-new", spaces: [] },
      ]);
    }
  });
});

describe("persistSpace", () => {
  it("keeps sibling orgs of the refreshed space untouched", async () => {
    const { getRegion } = await import("../../src/regions.js");
    const { persistSpace } = await import("../../src/space-sync-store.js");
    const { readStructure, writeStructure } = await import("../../src/structure.js");
    const siblingOrg = { name: "org-beta", spaces: [{ name: "dev", apps: [{ name: "keep-beta-app" }] }] };
    await writeStructure({
      syncedAt: FINISHED_AT,
      regions: [
        {
          key: "ap10",
          label: "ap10 region",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          accessible: true,
          orgs: [{ name: "org-alpha", spaces: [{ name: "dev", apps: [{ name: "old-app" }] }] }, siblingOrg],
        },
      ],
    });

    await persistSpace(getRegion("ap10"), "org-alpha", { name: "dev", apps: [{ name: "fresh-app" }] });

    await expect(readStructure()).resolves.toMatchObject({
      regions: [
        {
          key: "ap10",
          orgs: [{ name: "org-alpha", spaces: [{ name: "dev", apps: [{ name: "fresh-app" }] }] }, siblingOrg],
        },
      ],
    });
  });

  it("rejects a corrupt runtime state instead of overwriting it", async () => {
    const { cfRuntimeStatePath } = await import("../../src/paths.js");
    const { getRegion } = await import("../../src/regions.js");
    const { persistSpace } = await import("../../src/space-sync-store.js");
    const { readStructure } = await import("../../src/structure.js");
    await writeTextFile(cfRuntimeStatePath(), '{"syncId":');

    await expect(
      persistSpace(getRegion("ap10"), "org-alpha", { name: "dev", apps: [{ name: "fresh-app" }] }),
    ).rejects.toThrow(SyntaxError);
    await expect(readStructure()).resolves.toBeUndefined();
    await expect(readFile(cfRuntimeStatePath(), "utf8")).resolves.toBe('{"syncId":');
  });
});

describe("withTargetedRefreshLock", () => {
  it("returns the work result when the lock file was already removed", async () => {
    const { cfTargetedRefreshLockPath } = await import("../../src/paths.js");
    const { withTargetedRefreshLock } = await import("../../src/space-sync-store.js");

    const result = await withTargetedRefreshLock(async () => {
      await unlink(cfTargetedRefreshLockPath());
      return "refreshed";
    });

    expect(result).toBe("refreshed");
    expect(existsSync(cfTargetedRefreshLockPath())).toBe(false);
  });

  it("surfaces lock release errors other than a missing file", async () => {
    const { cfTargetedRefreshLockPath } = await import("../../src/paths.js");
    const { withTargetedRefreshLock } = await import("../../src/space-sync-store.js");

    await expect(
      withTargetedRefreshLock(async () => {
        await unlink(cfTargetedRefreshLockPath());
        await mkdir(cfTargetedRefreshLockPath());
        return "refreshed";
      }),
    ).rejects.toThrow(/EISDIR|EPERM/);
  });

  it("gives up without running the work once the lock wait times out", async () => {
    const { cfTargetedRefreshLockPath } = await import("../../src/paths.js");
    const { withTargetedRefreshLock } = await import("../../src/space-sync-store.js");
    await writeTextFile(cfTargetedRefreshLockPath(), "");
    const work = vi.fn(async () => "refreshed");
    vi.setSystemTime(new Date());
    const startedAt = Date.now();

    const pending = withTargetedRefreshLock(work);
    vi.setSystemTime(startedAt + TARGETED_REFRESH_LOCK_TIMEOUT_MS + 1);

    await expect(pending).rejects.toThrow(`Timed out acquiring file lock at ${cfTargetedRefreshLockPath()}`);
    expect(work).not.toHaveBeenCalled();
  });
});
