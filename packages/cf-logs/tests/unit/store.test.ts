import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type * as OsModule from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LogStoreEntry, LogStoreKey } from "../../src/types.js";

const KEY: LogStoreKey = {
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
  org: "sample-org",
  space: "sample",
  app: "demo-app",
};

function createEntry(app: string, rawText: string): LogStoreEntry {
  return {
    key: { ...KEY, app },
    rawText,
    fetchedAt: "2026-04-18T00:00:00.000Z",
    updatedAt: "2026-04-18T00:00:00.000Z",
    rowCount: 1,
    truncated: false,
  };
}

let tempHome = "";

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-cf-logs-test-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof OsModule>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
});

afterEach(async () => {
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

describe("store", () => {
  it("readStore returns an empty store when the file is missing", async () => {
    const { readStore } = await import("../../src/store.js");

    await expect(readStore()).resolves.toEqual({ version: 1, entries: [] });
  });

  it("writeStore persists entries readable by readStore", async () => {
    const { readStore, writeStore } = await import("../../src/store.js");
    const store = {
      version: 1 as const,
      entries: [
        {
          key: {
            apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
            org: "sample-org",
            space: "sample",
            app: "demo-app",
          },
          rawText: "sample-line",
          fetchedAt: "2026-04-18T00:00:00.000Z",
          updatedAt: "2026-04-18T00:00:00.000Z",
          rowCount: 1,
          truncated: false,
        },
      ],
    };

    await writeStore(store);

    await expect(readStore()).resolves.toEqual(store);
    const { cfLogsStorePath } = await import("../../src/paths.js");
    expect((await stat(cfLogsStorePath())).mode & 0o777).toBe(0o600);
  });

  it("readStore ignores malformed data gracefully", async () => {
    const { cfLogsStorePath } = await import("../../src/paths.js");
    const { readStore } = await import("../../src/store.js");

    await mkdir(dirname(cfLogsStorePath()), { recursive: true });
    await writeFile(cfLogsStorePath(), JSON.stringify({ version: 2 }), "utf8");

    await expect(readStore()).resolves.toEqual({ version: 1, entries: [] });
  });

  it("clearStore replaces existing entries with an empty store", async () => {
    const { clearStore, persistSnapshot, readStore } = await import("../../src/store.js");

    await persistSnapshot({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "sample-line",
      rows: [],
      logLimit: 300,
      fetchedAt: "2026-04-18T00:00:00.000Z",
    });

    await expect(readStore()).resolves.toMatchObject({ entries: expect.arrayContaining([]) });
    expect((await readStore()).entries.length).toBeGreaterThan(0);

    await clearStore();

    await expect(readStore()).resolves.toEqual({ version: 1, entries: [] });
  });

  it("persistSnapshot upserts by scope key and bounds oversized raw text", async () => {
    const { findStoreEntry, persistSnapshot, readStore } = await import("../../src/store.js");
    const rows = [
      {
        id: 1,
        timestamp: "09:14:40",
        timestampRaw: "2026-04-12T09:14:40.00+0700",
        source: "APP/0",
        stream: "OUT" as const,
        format: "text" as const,
        level: "info" as const,
        logger: "app",
        component: "",
        org: "",
        space: "",
        host: "app",
        method: "",
        request: "sample",
        status: "",
        latency: "",
        tenant: "",
        clientIp: "",
        requestId: "",
        correlationId: "",
        vcapRequestId: "",
        message: "sample",
        rawBody: "sample",
        jsonPayload: null,
        searchableText: "sample",
      },
    ];

    const first = await persistSnapshot({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "a".repeat(600_000),
      rows,
      logLimit: 300,
      fetchedAt: "2026-04-18T00:00:00.000Z",
    });

    expect(first.key.app).toBe("demo-app");
    expect(first.rawText.length).toBeLessThan(600_000);
    expect(first.truncated).toBe(true);

    await persistSnapshot({
      key: first.key,
      rawText: "updated",
      rows,
      logLimit: 300,
      fetchedAt: "2026-04-18T00:10:00.000Z",
    });

    const store = await readStore();
    expect(store.entries).toHaveLength(1);
    expect(findStoreEntry(store, first.key)?.rawText).toBe("updated");
  });

  it("upsertStoreEntry replaces only the entry with the same key", async () => {
    const { upsertStoreEntry } = await import("../../src/store.js");

    const updated = upsertStoreEntry(
      { version: 1, entries: [createEntry("demo-app", "first"), createEntry("other-app", "other")] },
      createEntry("demo-app", "replaced"),
    );

    expect(updated.entries.map((entry) => [entry.key.app, entry.rawText])).toEqual([
      ["demo-app", "replaced"],
      ["other-app", "other"],
    ]);
  });

  it("persistSnapshot stamps the write time and applies the default log limit when none is given", async () => {
    const { persistSnapshot } = await import("../../src/store.js");
    const before = Date.now();

    const entry = await persistSnapshot({ key: KEY, rawText: "a".repeat(400_000), rows: [] });

    expect(Date.parse(entry.fetchedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(entry.fetchedAt)).toBeLessThanOrEqual(Date.now());
    expect(entry.rawText).toHaveLength(360_000);
    expect(entry.truncated).toBe(true);
  });

  it("locks a custom store path beside it and keeps concurrent writers from losing entries", async () => {
    const { persistSnapshot, readStore } = await import("../../src/store.js");
    const { cfLogsStorePath } = await import("../../src/paths.js");
    const storePath = join(tempHome, "custom", "logs.json");

    await Promise.all([
      persistSnapshot({ key: KEY, rawText: "one", rows: [], storePath }),
      persistSnapshot({ key: { ...KEY, app: "other-app" }, rawText: "two", rows: [], storePath }),
    ]);

    const store = await readStore(storePath);
    expect(store.entries).toHaveLength(2);
    expect(store.entries.map((entry) => entry.key.app)).toEqual(expect.arrayContaining(["demo-app", "other-app"]));
    await expect(stat(`${storePath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(cfLogsStorePath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to read or overwrite a store file that is not valid JSON", async () => {
    const { persistSnapshot, readStore } = await import("../../src/store.js");
    const { cfLogsStorePath } = await import("../../src/paths.js");
    await mkdir(dirname(cfLogsStorePath()), { recursive: true });
    await writeFile(cfLogsStorePath(), '{"version":1,', "utf8");

    await expect(readStore()).rejects.toThrow(SyntaxError);
    await expect(persistSnapshot({ key: KEY, rawText: "new", rows: [] })).rejects.toThrow(SyntaxError);
    await expect(readFile(cfLogsStorePath(), "utf8")).resolves.toBe('{"version":1,');
  });
});
