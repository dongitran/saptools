import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CfStructure, RegionKey, RegionNode, RuntimeSyncState } from "../../src/types.js";

let tempHome: string;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-structure-runtime-test-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof NodeOs>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
});

afterEach(async () => {
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

function regionNode(key: RegionKey, orgNames: readonly string[]): RegionNode {
  return {
    key,
    label: `${key} region`,
    apiEndpoint: `https://api.cf.${key}.hana.ondemand.com`,
    accessible: true,
    orgs: orgNames.map((name) => ({ name, spaces: [] })),
  };
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeRuntimeState(state: RuntimeSyncState): Promise<void> {
  const { cfRuntimeStatePath } = await import("../../src/paths.js");
  await writeTextFile(cfRuntimeStatePath(), `${JSON.stringify(state, null, 2)}\n`);
}

describe("runtime state lifecycle", () => {
  it("ignores region merges from a sync that no longer owns the runtime state", async () => {
    const { initializeRuntimeState, mergeRuntimeRegion, readRuntimeState } = await import("../../src/structure.js");
    const initial = await initializeRuntimeState("current-sync", ["ap10"]);

    await expect(
      mergeRuntimeRegion("replaced-sync", ["ap10"], regionNode("ap10", ["org-ap"])),
    ).resolves.toBeUndefined();
    await expect(readRuntimeState()).resolves.toEqual(initial);
  });

  it("refuses to complete the runtime state of another sync", async () => {
    const { completeRuntimeState, initializeRuntimeState, readRuntimeState } = await import("../../src/structure.js");
    const initial = await initializeRuntimeState("current-sync", ["ap10"]);

    await expect(completeRuntimeState("replaced-sync")).rejects.toThrow(
      "Missing runtime state for sync replaced-sync",
    );
    await expect(readRuntimeState()).resolves.toEqual(initial);
  });

  it("completes in requested order without writing the stable structure by default", async () => {
    const { completeRuntimeState, initializeRuntimeState, mergeRuntimeRegion, readRuntimeState, readStructure } =
      await import("../../src/structure.js");
    await initializeRuntimeState("solo-sync", ["ap10", "eu10"]);
    await mergeRuntimeRegion("solo-sync", ["ap10", "eu10"], regionNode("eu10", ["org-eu"]));
    await mergeRuntimeRegion("solo-sync", ["ap10", "eu10"], regionNode("ap10", ["org-ap"]));

    const completed = await completeRuntimeState("solo-sync");

    expect(completed).toMatchObject({
      syncId: "solo-sync",
      status: "completed",
      completedRegionKeys: ["ap10", "eu10"],
      finishedAt: completed.updatedAt,
    });
    expect(completed.structure.regions).toEqual([regionNode("ap10", ["org-ap"]), regionNode("eu10", ["org-eu"])]);
    await expect(readRuntimeState()).resolves.toEqual(completed);
    await expect(readStructure()).resolves.toBeUndefined();
  });

  it("records the failure of the sync that owns the runtime state", async () => {
    const { failRuntimeState, initializeRuntimeState, readRuntimeState, readStructureView } = await import(
      "../../src/structure.js"
    );
    await initializeRuntimeState("doomed-sync", ["ap10", "eu10"]);

    await failRuntimeState("doomed-sync", "region walk crashed");

    const failed = await readRuntimeState();
    expect(failed).toMatchObject({
      syncId: "doomed-sync",
      status: "failed",
      error: "region walk crashed",
      finishedAt: expect.any(String),
    });
    expect(failed?.finishedAt).toBe(failed?.updatedAt);
    await expect(readStructureView()).resolves.toMatchObject({
      source: "runtime",
      metadata: {
        status: "failed",
        error: "region walk crashed",
        completedRegionKeys: [],
        pendingRegionKeys: ["ap10", "eu10"],
      },
    });
  });

  it("ignores failures reported by a sync that no longer owns the runtime state", async () => {
    const { failRuntimeState, initializeRuntimeState, readRuntimeState } = await import("../../src/structure.js");
    const initial = await initializeRuntimeState("current-sync", ["ap10"]);

    await failRuntimeState("replaced-sync", "late failure");

    await expect(readRuntimeState()).resolves.toEqual(initial);
  });
});

describe("persistRegion", () => {
  it("updates both the runtime and the stable structure once the sync has settled", async () => {
    const { persistRegion, readRuntimeState, readStructure, writeStructure } = await import("../../src/structure.js");
    const finishedAt = "2026-04-18T00:00:10.000Z";
    await writeStructure({ syncedAt: finishedAt, regions: [regionNode("ap10", ["org-ap"])] });
    await writeRuntimeState({
      syncId: "finished-sync",
      status: "completed",
      startedAt: "2026-04-18T00:00:00.000Z",
      updatedAt: finishedAt,
      finishedAt,
      requestedRegionKeys: ["ap10"],
      completedRegionKeys: ["ap10"],
      structure: { syncedAt: finishedAt, regions: [regionNode("ap10", ["org-ap"])] },
    });

    await expect(persistRegion(regionNode("eu10", ["org-eu"]))).resolves.toMatchObject({
      syncId: "finished-sync",
      status: "completed",
      completedRegionKeys: ["ap10", "eu10"],
      pendingRegionKeys: [],
    });

    const expectedRegions = [regionNode("ap10", ["org-ap"]), regionNode("eu10", ["org-eu"])];
    expect((await readStructure())?.regions).toEqual(expectedRegions);
    expect((await readRuntimeState())?.structure.regions).toEqual(expectedRegions);
  });

  it("keeps regions outside the requested list after the requested ones, in arrival order", async () => {
    const { persistRegion, readRuntimeState, readStructure } = await import("../../src/structure.js");
    const updatedAt = new Date().toISOString();
    await writeRuntimeState({
      syncId: "running-sync",
      status: "running",
      startedAt: updatedAt,
      updatedAt,
      requestedRegionKeys: ["ap10"],
      completedRegionKeys: ["ap10", "eu10"],
      structure: { syncedAt: updatedAt, regions: [regionNode("ap10", []), regionNode("eu10", [])] },
    });

    await expect(persistRegion(regionNode("us10", ["org-us"]))).resolves.toMatchObject({
      status: "running",
      completedRegionKeys: ["ap10", "eu10", "us10"],
      pendingRegionKeys: [],
    });

    const runtime = await readRuntimeState();
    expect(runtime?.completedRegionKeys).toEqual(["ap10", "eu10", "us10"]);
    expect(runtime?.structure.regions.map((region) => region.key)).toEqual(["ap10", "eu10", "us10"]);
    await expect(readStructure()).resolves.toBeUndefined();
  });
});

describe("structure snapshot reads", () => {
  it("serves the stable structure view when no runtime state exists", async () => {
    const { readStructureView, writeStructure } = await import("../../src/structure.js");
    const structure: CfStructure = {
      syncedAt: "2026-04-18T00:00:00.000Z",
      regions: [regionNode("ap10", ["org-ap"])],
    };
    await writeStructure(structure);

    await expect(readStructureView()).resolves.toEqual({
      source: "stable",
      structure,
      metadata: undefined,
    });
  });

  it("rejects a corrupt stable structure instead of treating it as missing", async () => {
    const { cfStructurePath } = await import("../../src/paths.js");
    const { readStructure } = await import("../../src/structure.js");
    await writeTextFile(cfStructurePath(), '{"syncedAt":');

    await expect(readStructure()).rejects.toThrow(SyntaxError);
  });

  it("rejects a sync history file that contains a corrupt line", async () => {
    const { cfSyncHistoryPath } = await import("../../src/paths.js");
    const { readSyncHistory } = await import("../../src/structure.js");
    const validEntry = JSON.stringify({
      at: "2026-04-18T00:00:00.000Z",
      syncId: "history-sync",
      pid: 1,
      hostname: "host",
      event: "sync_requested",
    });
    await writeTextFile(cfSyncHistoryPath(), `${validEntry}\n{"event":\n`);

    await expect(readSyncHistory()).rejects.toThrow(SyntaxError);
  });
});
