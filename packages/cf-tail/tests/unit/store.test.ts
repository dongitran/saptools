import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearTailStore,
  findTailStoreEntry,
  persistTailSnapshot,
  readTailStore,
} from "../../src/store.js";
import type { AppSnapshotResult } from "../../src/types.js";

let tmpDir = "";
let storePath = "";

function buildApp(name: string, rowCount: number): AppSnapshotResult {
  return {
    appName: name,
    rawText: "raw",
    rows: Array.from({ length: rowCount }, (_, index) => ({
      id: index + 1,
      timestamp: "12:14:40",
      timestampRaw: "2026-04-12T09:14:40.00+0700",
      source: "APP/PROC/WEB/0",
      stream: "OUT",
      format: "text",
      level: "info",
      logger: "app",
      component: "",
      org: "",
      space: "",
      host: "app",
      method: "",
      request: "ready",
      status: "",
      latency: "",
      tenant: "",
      clientIp: "",
      requestId: "",
      correlationId: "",
      vcapRequestId: "",
      message: "ready",
      rawBody: "ready",
      jsonPayload: null,
      searchableText: "ready",
    })),
    fetchedAt: "2026-04-12T09:14:40.000Z",
    truncated: false,
  };
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "cf-tail-store-"));
  storePath = join(tmpDir, "store.json");
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe("tail store", () => {
  it("returns an empty store before any writes", async () => {
    const store = await readTailStore(storePath);
    expect(store.entries).toEqual([]);
  });

  it("persists and re-reads aggregate entries", async () => {
    const entry = await persistTailSnapshot({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
      },
      fetchedAt: "2026-04-12T09:14:40.000Z",
      apps: [buildApp("alpha", 2), buildApp("beta", 1)],
      storePath,
    });
    expect(entry.appCount).toBe(2);
    expect(entry.rowCount).toBe(3);
    const store = await readTailStore(storePath);
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]?.apps.map((app) => app.appName)).toEqual(["alpha", "beta"]);
  });

  it("clears all entries", async () => {
    await persistTailSnapshot({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
      },
      fetchedAt: "2026-04-12T09:14:40.000Z",
      apps: [buildApp("alpha", 1)],
      storePath,
    });
    await clearTailStore(storePath);
    const store = await readTailStore(storePath);
    expect(store.entries).toEqual([]);
  });

  it("replaces the entry of a repeated target and keeps the entries of other targets", async () => {
    const devKey = { apiEndpoint: "https://api.cf.ap10.hana.ondemand.com", org: "sample-org", space: "dev" };
    const prodKey = { ...devKey, space: "prod" };
    await persistTailSnapshot({
      key: devKey,
      fetchedAt: "2026-04-12T09:00:00.000Z",
      apps: [buildApp("alpha", 1)],
      storePath,
    });
    await persistTailSnapshot({
      key: prodKey,
      fetchedAt: "2026-04-12T09:05:00.000Z",
      apps: [buildApp("beta", 2)],
      storePath,
    });
    await persistTailSnapshot({
      key: devKey,
      fetchedAt: "2026-04-12T09:10:00.000Z",
      apps: [buildApp("gamma", 1), buildApp("alpha", 3)],
      storePath,
    });

    const store = await readTailStore(storePath);

    expect(store.entries.map((entry) => entry.key.space)).toEqual(["dev", "prod"]);
    expect(findTailStoreEntry(store, devKey)).toMatchObject({
      fetchedAt: "2026-04-12T09:10:00.000Z",
      appCount: 2,
      rowCount: 4,
      apps: [
        { appName: "alpha", rowCount: 3, truncated: false },
        { appName: "gamma", rowCount: 1, truncated: false },
      ],
    });
    expect(findTailStoreEntry(store, prodKey)).toMatchObject({
      fetchedAt: "2026-04-12T09:05:00.000Z",
      rowCount: 2,
    });
    expect(findTailStoreEntry(store, { ...devKey, org: "other-org" })).toBeUndefined();
    expect(
      findTailStoreEntry(store, { ...devKey, apiEndpoint: "https://api.cf.eu10.hana.ondemand.com" }),
    ).toBeUndefined();
  });

  it.each([
    ["an unknown version", JSON.stringify({ version: 2, entries: [] })],
    ["an array", JSON.stringify(["not", "a", "store"])],
    ["null", "null"],
  ])("treats a store file holding %s as empty", async (_name, content) => {
    await writeFile(storePath, content, "utf8");

    await expect(readTailStore(storePath)).resolves.toEqual({ version: 1, entries: [] });
  });

  it("refuses to overwrite a store file that is not valid JSON", async () => {
    await writeFile(storePath, "{ not json", "utf8");

    await expect(readTailStore(storePath)).rejects.toThrow(SyntaxError);
    await expect(
      persistTailSnapshot({
        key: { apiEndpoint: "https://api.cf.ap10.hana.ondemand.com", org: "sample-org", space: "dev" },
        fetchedAt: "2026-04-12T09:00:00.000Z",
        apps: [buildApp("alpha", 1)],
        storePath,
      }),
    ).rejects.toThrow(SyntaxError);
    await expect(readFile(storePath, "utf8")).resolves.toBe("{ not json");
    await expect(access(`${storePath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
