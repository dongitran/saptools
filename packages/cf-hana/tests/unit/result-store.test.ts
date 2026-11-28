import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, stat, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearResultSessions,
  createResultSession,
  listResultSessions,
  pruneResultSessions,
  readResultSession,
  tryCreateResultSession,
} from "../../src/result-store.js";
import type { HanaClientInfo, QueryResult } from "../../src/types.js";

let rootDir: string;

const info: HanaClientInfo = {
  selector: "eu10/neutral-org/dev/neutral-app",
  appName: "neutral-app",
  host: "hana.example.internal",
  schema: "APP_SCHEMA",
  role: "runtime",
  driver: "fake",
  credentialSource: "live",
};

function sampleResult(): QueryResult {
  return {
    rows: [
      {
        ID: 1,
        CONTENT: "full\ntext",
        PAYLOAD: '{"items":[{"name":"Alpha"}]}',
        DATA: Buffer.from([0, 1, 255]),
        WHEN: new Date("2026-06-25T00:00:00.000Z"),
        ACTIVE: true,
        EMPTY: null,
      },
    ],
    columns: [
      { name: "ID", typeName: "INTEGER" },
      { name: "CONTENT", typeName: "NCLOB" },
      { name: "PAYLOAD", typeName: "NCLOB" },
      { name: "DATA", typeName: "BLOB" },
      { name: "WHEN", typeName: "TIMESTAMP" },
      { name: "ACTIVE", typeName: "BOOLEAN" },
      { name: "EMPTY", typeName: "NVARCHAR" },
    ],
    rowCount: 1,
    statement: "select",
    truncated: true,
    elapsedMs: 5,
  };
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "cf-hana-results-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(rootDir, { recursive: true, force: true });
});

describe("result store", () => {
  it("round-trips exact typed result values", async () => {
    const created = await createResultSession(
      { result: sampleResult(), info, ttlMinutes: 60 },
      {
        saptoolsRoot: rootDir,
        now: () => new Date("2026-06-25T00:00:00.000Z"),
        ref: "qabc12345",
      },
    );

    const loaded = await readResultSession("qabc12345", {
      saptoolsRoot: rootDir,
      now: () => new Date("2026-06-25T00:30:00.000Z"),
    });

    expect(created.expiresAt).toBe("2026-06-25T01:00:00.000Z");
    expect(loaded.result).toEqual(sampleResult());
    expect(loaded.info).toEqual(info);
  });

  it("defaults saved result refs to a seven-day TTL", async () => {
    const created = await createResultSession(
      { result: sampleResult(), info },
      {
        saptoolsRoot: rootDir,
        now: () => new Date("2026-06-25T00:00:00.000Z"),
        ref: "qabc12345",
      },
    );

    expect(created.ttlMinutes).toBe(10_080);
    expect(created.expiresAt).toBe("2026-07-02T00:00:00.000Z");
  });

  it("creates restricted result directories and files", async () => {
    const session = await createResultSession(
      { result: sampleResult(), info },
      { saptoolsRoot: rootDir, ref: "qabc12345" },
    );

    const directoryMode = (await stat(session.directory)).mode & 0o777;
    const fileMode = (await stat(session.path)).mode & 0o777;

    expect(directoryMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
  });

  it("rejects duplicate display names before saving", async () => {
    const result: QueryResult = {
      ...sampleResult(),
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "ID", typeName: "INTEGER" },
      ],
    };

    await expect(
      createResultSession({ result, info }, { saptoolsRoot: rootDir }),
    ).rejects.toThrow(/unique SQL aliases/);
  });

  it("rejects a session that exceeds its byte ceiling", async () => {
    await expect(
      createResultSession(
        { result: sampleResult(), info },
        { saptoolsRoot: rootDir, maxBytes: 10 },
      ),
    ).rejects.toThrow(/storage limit/);
  });

  it("fails soft when an automatic result save exceeds its byte ceiling", async () => {
    await expect(
      tryCreateResultSession(
        { result: sampleResult(), info },
        { saptoolsRoot: rootDir, maxBytes: 10 },
      ),
    ).resolves.toMatchObject({ saved: false, reason: "too-large" });
    await expect(listResultSessions({ saptoolsRoot: rootDir })).resolves.toEqual([]);
  });

  it("lists active sessions and prunes expired sessions", async () => {
    await createResultSession(
      { result: sampleResult(), info, ttlMinutes: 60 },
      {
        saptoolsRoot: rootDir,
        now: () => new Date("2026-06-25T00:00:00.000Z"),
        ref: "qabc12345",
      },
    );

    const active = await listResultSessions({
      saptoolsRoot: rootDir,
      now: () => new Date("2026-06-25T00:30:00.000Z"),
    });
    const removed = await pruneResultSessions({
      saptoolsRoot: rootDir,
      now: () => new Date("2026-06-25T01:01:00.000Z"),
    });

    expect(active).toEqual([
      expect.objectContaining({ ref: "qabc12345", rowCount: 1 }),
    ]);
    expect(removed).toEqual({ removed: 1, failed: 0, retainedRefs: [] });
    await expect(
      readResultSession("qabc12345", { saptoolsRoot: rootDir }),
    ).rejects.toThrow(/not found or expired/);
  });

  it("clears every result session", async () => {
    await createResultSession(
      { result: sampleResult(), info },
      { saptoolsRoot: rootDir, ref: "qabc12345" },
    );
    await createResultSession(
      { result: sampleResult(), info },
      { saptoolsRoot: rootDir, ref: "qdef67890" },
    );

    expect(await clearResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 2, failures: [] });
    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([]);
  });
});

const resultsDir = (): string => join(rootDir, "cf-hana", "results");

/** Plant a session directory by hand, so a manifest can be malformed in ways `createResultSession` never writes. */
async function plant(ref: string, manifest: string | undefined, extraFile?: string): Promise<string> {
  const directory = join(resultsDir(), ref);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (manifest !== undefined) {
    await writeFile(join(directory, "manifest.json"), manifest, { encoding: "utf8", mode: 0o600 });
  }
  if (extraFile !== undefined) {
    await writeFile(join(directory, extraFile), "payload\n", { encoding: "utf8", mode: 0o600 });
  }
  return directory;
}

function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    ref: "q00000001",
    createdAt: "2026-09-01T00:00:00.000Z",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ttlMinutes: 10_080,
    info,
    result: {
      columns: [{ name: "ID", typeName: "INTEGER" }],
      rows: [[{ kind: "number", value: 1 }]],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 1,
    },
    ...overrides,
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf8");
    return true;
  } catch {
    return false;
  }
}

/** chmod-based tests are meaningless as root, which bypasses the permission bits entirely. */
const asUnprivilegedUser = process.getuid !== undefined && process.getuid() !== 0;

describe("prune never deletes what it cannot read", () => {
  it("retains a manifest written by a newer version instead of deleting it", async () => {
    const directory = await plant("q00000002", manifestJson({ version: 2 }));

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000002"] });
    expect(await exists(join(directory, "manifest.json"))).toBe(true);
  });

  it("retains a manifest that is not valid JSON", async () => {
    const directory = await plant("q00000003", '{"version":1,"result":{');

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000003"] });
    expect(await exists(join(directory, "manifest.json"))).toBe(true);
  });

  it.skipIf(!asUnprivilegedUser)("retains a manifest that exists but cannot be read", async () => {
    const directory = await plant("q00000004", manifestJson());
    const manifest = join(directory, "manifest.json");
    await chmod(manifest, 0o000);
    try {
      expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000004"] });
      expect(await readdir(directory)).toEqual(["manifest.json"]);
    } finally {
      await chmod(manifest, 0o600);
    }
  });

  it("removes a ref directory that holds nothing at all", async () => {
    await plant("q00000005", undefined);

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 1, failed: 0, retainedRefs: [] });
    expect(await readdir(resultsDir())).toEqual([]);
  });

  it.skipIf(!asUnprivilegedUser)("retains a ref directory it cannot confirm is empty", async () => {
    // Traversable but not listable: the manifest lookup returns ENOENT, so the
    // manifest reads as absent, but `readdir` then fails — and a directory whose
    // emptiness cannot be established must not be reclaimed.
    const directory = await plant("q00000010", undefined);
    await chmod(directory, 0o100);
    try {
      expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000010"] });
    } finally {
      await chmod(directory, 0o700);
    }
  });

  it("retains a ref directory whose payload sits under a filename this version does not know", async () => {
    const directory = await plant("q00000006", undefined, "some-future-name.json");

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000006"] });
    expect(await exists(join(directory, "some-future-name.json"))).toBe(true);
  });
});

describe("expiry can always be resolved", () => {
  it("falls back to createdAt + ttlMinutes when expiresAt is unparseable", async () => {
    await plant("q00000007", manifestJson({ expiresAt: "not-a-date", createdAt: new Date().toISOString(), ttlMinutes: 60 }));

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: [] });
    await expect(readResultSession("q00000007", { saptoolsRoot: rootDir })).resolves.toBeDefined();
  });

  it("retains a session whose ttlMinutes is too large to add, rather than dating it", async () => {
    // `Number.isFinite(1e308)` is true, but `1e308 * 60_000` overflows to
    // `Infinity`. A `Date` also cannot hold anything past ±8.64e15 ms, so a
    // merely-finite product is not enough — the expiry has to be representable.
    await plant("q00000011", manifestJson({ expiresAt: "not-a-date", createdAt: "2026-09-01T00:00:00.000Z", ttlMinutes: 1e308 }));

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({
      removed: 0,
      failed: 0,
      retainedRefs: ["q00000011"],
    });
    await expect(readResultSession("q00000011", { saptoolsRoot: rootDir })).rejects.toThrow(
      /not in a format this version of/,
    );
  });

  it("retains a session whose ttlMinutes is a safe integer but dates past any clock", async () => {
    // The bound is what a `Date` can hold, not what a float can hold: `Number.isSafeInteger`
    // admits a ttlMinutes whose product reaches 5.4e20 — a *finite*
    // expiry no clock can ever reach — immortal, and previously uncounted.
    await plant("q00000011", manifestJson({ expiresAt: "not-a-date", createdAt: "2026-09-01T00:00:00.000Z", ttlMinutes: 1_000_000_000_000 }));

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({
      removed: 0,
      failed: 0,
      retainedRefs: ["q00000011"],
    });
    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([]);
  });

  it("retains a session with no resolvable expiry, rather than deleting readable rows", async () => {
    // Deleting this would destroy rows the store can read perfectly well, and
    // would single out the one unreadable case that *is* recoverable — for
    // instance a newer version that changed only the timestamp encoding.
    await plant("q00000008", manifestJson({ expiresAt: "not-a-date", createdAt: "also-not-a-date" }));

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({
      removed: 0,
      failed: 0,
      retainedRefs: ["q00000008"],
    });
    await expect(readResultSession("q00000008", { saptoolsRoot: rootDir })).rejects.toThrow(
      /not in a format this version of/,
    );
  });

  it.skipIf(!asUnprivilegedUser)("expires a stale session on read even when prune could not remove it", async () => {
    await plant("q00000009", manifestJson({ expiresAt: "2020-01-01T00:00:00.000Z" }));
    await chmod(resultsDir(), 0o500);
    try {
      await expect(readResultSession("q00000009", { saptoolsRoot: rootDir })).rejects.toThrow(/not found or expired/);
      expect(await exists(join(resultsDir(), "q00000009", "manifest.json"))).toBe(true);
    } finally {
      await chmod(resultsDir(), 0o700);
    }
  });
});

describe("a broken store never blocks the operation the user asked for", () => {
  it.skipIf(!asUnprivilegedUser)("counts an undeletable expired session instead of aborting the sweep", async () => {
    const live = await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir });
    await plant("q0000000a", manifestJson({ expiresAt: "2020-01-01T00:00:00.000Z" }));
    await chmod(resultsDir(), 0o500);
    try {
      expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 1, retainedRefs: [] });
      await expect(readResultSession(live.ref, { saptoolsRoot: rootDir })).resolves.toBeDefined();
      expect(await listResultSessions({ saptoolsRoot: rootDir })).toHaveLength(1);
    } finally {
      await chmod(resultsDir(), 0o700);
    }
  });

  it.skipIf(!asUnprivilegedUser)("still reads a live ref when the results directory cannot even be listed", async () => {
    const live = await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir });
    await chmod(resultsDir(), 0o100);
    try {
      await expect(pruneResultSessions({ saptoolsRoot: rootDir })).rejects.toThrow();
      await expect(readResultSession(live.ref, { saptoolsRoot: rootDir })).resolves.toMatchObject({ ref: live.ref });
    } finally {
      await chmod(resultsDir(), 0o700);
    }
  });
});

describe("read failures are distinguishable", () => {
  it.skipIf(!asUnprivilegedUser)("reports an unreadable manifest as unreadable, not as missing", async () => {
    const directory = await plant("q0000000b", manifestJson());
    await chmod(join(directory, "manifest.json"), 0o000);
    try {
      await expect(readResultSession("q0000000b", { saptoolsRoot: rootDir })).rejects.toThrow(
        `Saved result "q0000000b" exists but could not be read (EACCES: permission denied); ` +
          `check permissions on ${join(directory, "manifest.json")}`,
      );
      await expect(readResultSession("q0000000b", { saptoolsRoot: rootDir })).rejects.toMatchObject({
        code: "RESULT_UNREADABLE",
      });
    } finally {
      await chmod(join(directory, "manifest.json"), 0o600);
    }
  });

  it("reports an unrecognized manifest as a format it does not understand, and leaves it alone", async () => {
    const directory = await plant("q0000000c", manifestJson({ version: 2 }));

    await expect(readResultSession("q0000000c", { saptoolsRoot: rootDir })).rejects.toThrow(
      /not in a format this version of cf-hana understands/,
    );
    expect(await exists(join(directory, "manifest.json"))).toBe(true);
  });

  it("still reports a genuinely absent ref as not found", async () => {
    await expect(readResultSession("q0000000d", { saptoolsRoot: rootDir })).rejects.toThrow(/not found or expired/);
  });
});

describe("the addressable ref wins over the manifest's own copy", () => {
  it("lists and resolves by directory name, and points directory/path at it", async () => {
    await plant("q0000000e", manifestJson({ ref: "q11112222" }));

    const summaries = await listResultSessions({ saptoolsRoot: rootDir });
    expect(summaries.map((summary) => summary.ref)).toEqual(["q0000000e"]);

    const session = await readResultSession("q0000000e", { saptoolsRoot: rootDir });
    expect(session.ref).toBe("q0000000e");
    expect(session.directory).toBe(join(resultsDir(), "q0000000e"));
    expect(session.path).toBe(join(resultsDir(), "q0000000e", "manifest.json"));
  });

  it.skipIf(!asUnprivilegedUser)("omits an expired session it was unable to delete", async () => {
    // The read-only results directory is what makes this test test anything: the
    // injected `now` also reaches the implicit prune, so without it the fixture
    // would simply be deleted and the empty result would come from there rather
    // than from the list-side expiry filter.
    await plant("q0000000f", manifestJson({ expiresAt: "2020-01-01T00:00:00.000Z" }));
    await chmod(resultsDir(), 0o500);
    try {
      const summaries = await listResultSessions({
        saptoolsRoot: rootDir,
        now: () => new Date("2020-01-02T00:00:00.000Z"),
      });
      expect(summaries).toEqual([]);
      expect(await exists(join(resultsDir(), "q0000000f", "manifest.json"))).toBe(true);
    } finally {
      await chmod(resultsDir(), 0o700);
    }
  });
});

describe("tryCreateResultSession still swallows failures for the auto-save path", () => {
  it("returns the failure rather than throwing", async () => {
    expect(
      await tryCreateResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, maxBytes: 1 }),
    ).toMatchObject({ saved: false });
  });
});

describe("column names that are also Object.prototype members", () => {
  it("reads back a column aliased __proto__ or constructor as its own exact value", async () => {
    const result: QueryResult = {
      // The driver builds rows this way, so `__proto__` is an own property.
      rows: [Object.fromEntries([["__proto__", 1], ["constructor", "c"], ["B", Buffer.from([7])]])],
      columns: [
        { name: "__proto__", typeName: "INTEGER" },
        { name: "constructor", typeName: "NVARCHAR" },
        { name: "B", typeName: "BLOB" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 1,
    };
    await createResultSession({ result, info }, { saptoolsRoot: rootDir, ref: "qabc12345" });

    const [row] = (await readResultSession("qabc12345", { saptoolsRoot: rootDir })).result.rows;

    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row ?? {})).toEqual(["__proto__", "constructor", "B"]);
    expect(Object.getOwnPropertyDescriptor(row, "__proto__")?.value).toBe(1);
    expect(Object.getOwnPropertyDescriptor(row, "constructor")?.value).toBe("c");
  });

  it("never lets a saved Buffer in a __proto__ column become the row's prototype", async () => {
    const result: QueryResult = {
      rows: [Object.fromEntries([["__proto__", Buffer.from([1, 2])]])],
      columns: [{ name: "__proto__", typeName: "BLOB" }],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 1,
    };
    await createResultSession({ result, info }, { saptoolsRoot: rootDir, ref: "qabc12345" });

    const [row] = (await readResultSession("qabc12345", { saptoolsRoot: rootDir })).result.rows;

    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(row, "__proto__")?.value).toEqual(Buffer.from([1, 2]));
  });
});

describe("the cell limit of the compact output a result was saved from", () => {
  it("is stored with the session and read back", async () => {
    const created = await createResultSession(
      { result: sampleResult(), info, cellLimit: 200 },
      { saptoolsRoot: rootDir, ref: "qabc12345" },
    );

    expect(created.cellLimit).toBe(200);
    await expect(readResultSession("qabc12345", { saptoolsRoot: rootDir })).resolves.toMatchObject({ cellLimit: 200 });
    const manifest = JSON.parse(await readFile(created.path, "utf8")) as { readonly cellLimit?: unknown };
    expect(manifest.cellLimit).toBe(200);
  });

  it("defaults to the CLI's default cell limit", async () => {
    const created = await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" });

    expect(created.cellLimit).toBe(128);
  });

  it("is 128 for a session saved before the limit was recorded, or with one this version cannot use", async () => {
    await plant("q00000012", manifestJson());
    await plant("q00000013", manifestJson({ cellLimit: "200" }));
    await plant("q00000014", manifestJson({ cellLimit: 0 }));

    await expect(readResultSession("q00000012", { saptoolsRoot: rootDir })).resolves.toMatchObject({ cellLimit: 128 });
    await expect(readResultSession("q00000013", { saptoolsRoot: rootDir })).resolves.toMatchObject({ cellLimit: 128 });
    await expect(readResultSession("q00000014", { saptoolsRoot: rootDir })).resolves.toMatchObject({ cellLimit: 128 });
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses cell limit %s before touching the store", async (cellLimit) => {
    await expect(
      createResultSession({ result: sampleResult(), info, cellLimit }, { saptoolsRoot: rootDir }),
    ).rejects.toThrow("Saved result cell limit must be a positive safe integer");
    await expect(readdir(rootDir)).resolves.toEqual([]);
  });
});

describe("the saved result TTL ceiling", () => {
  it("refuses a TTL above one year with a clear message instead of an invalid date", async () => {
    await expect(
      createResultSession({ result: sampleResult(), info, ttlMinutes: 1_000_000_000_000 }, { saptoolsRoot: rootDir }),
    ).rejects.toThrow("Result TTL must be at most 525600 minutes (365 days)");
    await expect(
      createResultSession({ result: sampleResult(), info, ttlMinutes: 525_601 }, { saptoolsRoot: rootDir }),
    ).rejects.toMatchObject({ code: "CONFIG" });
    await expect(readdir(rootDir)).resolves.toEqual([]);
  });

  it("accepts exactly one year", async () => {
    const created = await createResultSession(
      { result: sampleResult(), info, ttlMinutes: 525_600 },
      { saptoolsRoot: rootDir, now: () => new Date("2026-01-01T00:00:00.000Z"), ref: "qabc12345" },
    );

    expect(created.expiresAt).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("a manifest that is not a saved result at all", () => {
  it.each([
    ["is not JSON", '{"version":1,"result":{'],
    ["is JSON but not an object", "[1,2]"],
    ["has this version's number but not its shape", JSON.stringify({ version: 1, ref: "q0000001a" })],
    ["has no version", JSON.stringify({ ref: "q0000001a" })],
    ["has a version that is not a number above 1", JSON.stringify({ version: "2", ref: "q0000001a" })],
    ["has a version of 0", JSON.stringify({ version: 0, ref: "q0000001a" })],
  ])("is reported as unreadable or corrupt when it %s, and left in place", async (_label, manifest) => {
    const directory = await plant("q0000001a", manifest);

    await expect(readResultSession("q0000001a", { saptoolsRoot: rootDir })).rejects.toThrow(
      `Saved result "q0000001a" is unreadable or corrupt. It has been left in place at ${join(directory, "manifest.json")}.`,
    );
    await expect(readResultSession("q0000001a", { saptoolsRoot: rootDir })).rejects.toMatchObject({ code: "RESULT_UNREADABLE" });
    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q0000001a"] });
    expect(await exists(join(directory, "manifest.json"))).toBe(true);
  });

  it("keeps the newer-version wording for JSON with a version this one does not know", async () => {
    await plant("q0000001b", manifestJson({ version: 2 }));

    await expect(readResultSession("q0000001b", { saptoolsRoot: rootDir })).rejects.toThrow(
      /not in a format this version of cf-hana understands\. .* a newer cf-hana may be able to read it\./,
    );
  });
});

const T0 = "2026-06-25T00:00:00.000Z";

function at(iso: string): () => Date {
  return () => new Date(iso);
}

async function sortedEntries(path: string): Promise<readonly string[]> {
  return [...(await readdir(path))].sort();
}

describe("a summary is saved beside each manifest", () => {
  it("is written with the manifest, private, and holds what result list prints", async () => {
    const created = await createResultSession(
      { result: sampleResult(), info, ttlMinutes: 60 },
      { saptoolsRoot: rootDir, now: at(T0), ref: "qabc12345" },
    );
    const summaryPath = join(created.directory, "summary.json");

    await expect(sortedEntries(created.directory)).resolves.toEqual(["manifest.json", "summary.json"]);
    expect((await stat(summaryPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(summaryPath, "utf8"))).toEqual({
      version: 1,
      ref: "qabc12345",
      createdAt: T0,
      expiresAt: "2026-06-25T01:00:00.000Z",
      rowCount: 1,
      columnCount: 7,
      truncated: true,
    });
  });

  it("is what list and prune go by, so they never parse the manifest of a ref that has one", async () => {
    // The manifest is damaged after the save; only `result show` reads it, and says so.
    const created = await createResultSession(
      { result: sampleResult(), info, ttlMinutes: 60 },
      { saptoolsRoot: rootDir, now: at(T0), ref: "qabc12345" },
    );
    await writeFile(created.path, "{ not json", "utf8");
    const early = { saptoolsRoot: rootDir, now: at("2026-06-25T00:30:00.000Z") };

    expect(await listResultSessions(early)).toEqual([
      {
        ref: "qabc12345",
        createdAt: T0,
        expiresAt: "2026-06-25T01:00:00.000Z",
        rowCount: 1,
        columnCount: 7,
        truncated: true,
      },
    ]);
    expect(await pruneResultSessions(early)).toEqual({ removed: 0, failed: 0, retainedRefs: [] });
    await expect(readResultSession("qabc12345", early)).rejects.toThrow(/is unreadable or corrupt/);
    expect(
      await pruneResultSessions({ saptoolsRoot: rootDir, now: at("2026-06-25T01:01:00.000Z") }),
    ).toEqual({ removed: 1, failed: 0, retainedRefs: [] });
  });

  it("lets any store operation remove an expired session by its summary", async () => {
    await createResultSession(
      { result: sampleResult(), info, ttlMinutes: 60 },
      { saptoolsRoot: rootDir, now: at(T0), ref: "q20000001" },
    );

    await createResultSession(
      { result: sampleResult(), info },
      { saptoolsRoot: rootDir, now: at("2026-06-25T02:00:00.000Z"), ref: "q20000002" },
    );

    expect(await readdir(resultsDir())).toEqual(["q20000002"]);
  });

  it("removes an expired ref saved without a summary at the first command that touches the store", async () => {
    // An earlier version saved it: learning its expiry means parsing the whole manifest, once.
    await plant("q00000020", manifestJson({ expiresAt: "2020-01-01T00:00:00.000Z" }));
    await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" });

    await expect(sortedEntries(resultsDir())).resolves.toEqual(["qabc12345"]);
  });

  it("gives an active ref saved without a summary its summary when a command first reads it", async () => {
    const directory = await plant("q00000023", manifestJson({ createdAt: T0, expiresAt: "2099-01-01T00:00:00.000Z" }));
    await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12346" });

    const summary: unknown = JSON.parse(await readFile(join(directory, "summary.json"), "utf8"));
    expect(summary).toMatchObject({ version: 1, ref: "q00000023", expiresAt: "2099-01-01T00:00:00.000Z", rowCount: 1 });
    expect((await stat(join(directory, "summary.json"))).mode & 0o777).toBe(0o600);
  });

  it("lists a ref saved without a summary from its manifest", async () => {
    await plant("q00000021", manifestJson({ createdAt: T0, expiresAt: "2099-01-01T00:00:00.000Z" }));

    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([
      { ref: "q00000021", createdAt: T0, expiresAt: "2099-01-01T00:00:00.000Z", rowCount: 1, columnCount: 1, truncated: false },
    ]);
  });

  it("falls back to the manifest when the summary cannot be used", async () => {
    const directory = await plant("q00000022", manifestJson({ createdAt: T0, expiresAt: "2099-01-01T00:00:00.000Z" }));
    await writeFile(join(directory, "summary.json"), '{"version":1,"rowCount":"many"}', "utf8");

    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([
      expect.objectContaining({ ref: "q00000022", rowCount: 1, expiresAt: "2099-01-01T00:00:00.000Z" }),
    ]);
    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: [] });
  });
});

describe("a manifest with the right outline but content this version never writes", () => {
  const goodResult = {
    columns: [{ name: "ID", typeName: "INTEGER" }],
    rows: [[{ kind: "number", value: 1 }]],
    rowCount: 1,
    statement: "select",
    truncated: false,
    elapsedMs: 1,
  };

  it.each([
    ["a null column", { columns: [null] }],
    ["a column without a type name", { columns: [{ name: "ID" }] }],
    ["a column whose source name is not text", { columns: [{ name: "ID", typeName: "INTEGER", sourceName: 7 }] }],
    [
      "two columns of one name",
      {
        columns: [{ name: "ID", typeName: "INTEGER" }, { name: "ID", typeName: "INTEGER" }],
        rows: [[{ kind: "number", value: 1 }, { kind: "number", value: 2 }]],
      },
    ],
    ["a null row", { rows: [null] }],
    ["a row with fewer cells than columns", { rows: [[]] }],
    ["a row with more cells than columns", { rows: [[{ kind: "number", value: 1 }, { kind: "number", value: 2 }]] }],
    ["a null cell", { rows: [[null]] }],
    ["a cell of a kind this version does not know", { rows: [[{ kind: "bigint", value: "1" }]] }],
    ["a cell whose value is not of its kind", { rows: [[{ kind: "number", value: "1" }]] }],
    ["a text cell without a value", { rows: [[{ kind: "string" }]] }],
    [
      "a date cell that is not a date",
      { columns: [{ name: "WHEN", typeName: "TIMESTAMP" }], rows: [[{ kind: "date", value: "not-a-date" }]] },
    ],
    [
      "a binary cell that is not base64",
      { columns: [{ name: "DATA", typeName: "BLOB" }], rows: [[{ kind: "buffer", value: "not base64!" }]] },
    ],
    [
      "a binary cell with misplaced padding",
      { columns: [{ name: "DATA", typeName: "BLOB" }], rows: [[{ kind: "buffer", value: "AQ=I" }]] },
    ],
    ["a row count that is not a count", { rowCount: -1 }],
    ["a statement kind this version does not know", { statement: "drop" }],
    ["a truncation flag that is not a boolean", { truncated: "no" }],
    ["an elapsed time that is not a number", { elapsedMs: "1" }],
  ])("is reported as unreadable or corrupt when it has %s, is not listed, and is left in place", async (_label, overrides) => {
    const directory = await plant("q0000001c", manifestJson({ result: { ...goodResult, ...overrides } }));

    await expect(readResultSession("q0000001c", { saptoolsRoot: rootDir })).rejects.toThrow(
      `Saved result "q0000001c" is unreadable or corrupt. It has been left in place at ${join(directory, "manifest.json")}.`,
    );
    await expect(readResultSession("q0000001c", { saptoolsRoot: rootDir })).rejects.toMatchObject({ code: "RESULT_UNREADABLE" });
    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([]);
    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q0000001c"] });
    expect(await exists(join(directory, "manifest.json"))).toBe(true);
  });

  it.each([
    ["is not an object", "app"],
    ["has a host that is not text", { ...info, host: 5 }],
  ])("is reported as unreadable or corrupt when its info %s", async (_label, badInfo) => {
    await plant("q0000001d", manifestJson({ info: badInfo }));

    await expect(readResultSession("q0000001d", { saptoolsRoot: rootDir })).rejects.toThrow(/"q0000001d" is unreadable or corrupt/);
  });

  it("still reads every kind of cell this version writes, an empty binary value and older info included", async () => {
    await plant(
      "q0000001e",
      manifestJson({
        // Earlier versions recorded where the credentials came from as "cache" or "fresh".
        info: { ...info, credentialSource: "cache" },
        result: {
          ...goodResult,
          columns: ["A", "B", "C", "D", "E", "F", "G"].map((name) => ({ name, typeName: "NVARCHAR" })),
          rows: [
            [
              { kind: "null" },
              { kind: "string", value: "" },
              { kind: "number", value: -1.5 },
              { kind: "boolean", value: false },
              { kind: "date", value: "2026-06-25T00:00:00.000Z" },
              { kind: "buffer", value: "" },
              { kind: "buffer", value: "AAH/" },
            ],
          ],
        },
      }),
    );

    const [row] = (await readResultSession("q0000001e", { saptoolsRoot: rootDir })).result.rows;

    expect(row).toEqual({
      A: null,
      B: "",
      C: -1.5,
      D: false,
      E: new Date("2026-06-25T00:00:00.000Z"),
      F: Buffer.alloc(0),
      G: Buffer.from([0, 1, 255]),
    });
  });
});

describe("a ref that is not a directory holding a manifest gets one answer everywhere", () => {
  it("reports a ref directory without a manifest as unreadable, as prune does", async () => {
    const directory = await plant("q00000030", undefined, "some-future-name.json");

    await expect(readResultSession("q00000030", { saptoolsRoot: rootDir })).rejects.toThrow(
      `Saved result "q00000030" is unreadable or corrupt: ${directory} has no manifest.json. It has been left in place.`,
    );
    await expect(readResultSession("q00000030", { saptoolsRoot: rootDir })).rejects.toMatchObject({ code: "RESULT_UNREADABLE" });
    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000030"] });
    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([]);
  });

  it("reports a session whose manifest was deleted, though its summary remains, the same way", async () => {
    const created = await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" });
    await rm(created.path);

    await expect(readResultSession("qabc12345", { saptoolsRoot: rootDir })).rejects.toThrow(
      `Saved result "qabc12345" is unreadable or corrupt: ${created.directory} has no manifest.json. It has been left in place.`,
    );
    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([]);
    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["qabc12345"] });
  });

  it("treats an empty ref directory as not found, and reclaims it", async () => {
    await plant("q00000031", undefined);

    await expect(readResultSession("q00000031", { saptoolsRoot: rootDir })).rejects.toThrow(
      'Saved result "q00000031" not found or expired',
    );
    expect(await readdir(resultsDir())).toEqual([]);
  });

  async function plantLinkedRef(manifest: string): Promise<{ readonly link: string; readonly target: string }> {
    const target = join(rootDir, "elsewhere", "q00000032");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "manifest.json"), manifest, "utf8");
    await mkdir(resultsDir(), { recursive: true });
    const link = join(resultsDir(), "q00000032");
    await symlink(target, link);
    return { link, target };
  }

  it("never follows a ref that is a symbolic link, to show, list or prune it", async () => {
    const { link, target } = await plantLinkedRef(manifestJson());

    await expect(readResultSession("q00000032", { saptoolsRoot: rootDir })).rejects.toThrow(
      `Saved result "q00000032" is unreadable or corrupt: ${link} is a symbolic link, which cf-hana does not follow. ` +
        "It has been left in place.",
    );
    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([]);
    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000032"] });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await exists(join(target, "manifest.json"))).toBe(true);
  });

  it("never deletes what an expired symbolic-link ref points at", async () => {
    const { link, target } = await plantLinkedRef(manifestJson({ expiresAt: "2020-01-01T00:00:00.000Z" }));

    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000032"] });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await exists(join(target, "manifest.json"))).toBe(true);
  });

  it("lets clear remove a symbolic-link ref itself, never what it points at", async () => {
    const { link, target } = await plantLinkedRef(manifestJson());

    expect(await clearResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 1, failures: [] });
    await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await exists(join(target, "manifest.json"))).toBe(true);
  });

  it("treats a file named like a ref the same way", async () => {
    await mkdir(resultsDir(), { recursive: true });
    const file = join(resultsDir(), "q00000033");
    await writeFile(file, "not a saved result", "utf8");

    await expect(readResultSession("q00000033", { saptoolsRoot: rootDir })).rejects.toThrow(
      `Saved result "q00000033" is unreadable or corrupt: ${file} is not a directory. It has been left in place.`,
    );
    expect(await listResultSessions({ saptoolsRoot: rootDir })).toEqual([]);
    expect(await pruneResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 0, failed: 0, retainedRefs: ["q00000033"] });
    expect(await clearResultSessions({ saptoolsRoot: rootDir })).toEqual({ removed: 1, failures: [] });
  });
});

describe("a save that fails says why", () => {
  /** The size of the manifest `sampleResult()` saves as, measured by saving it elsewhere. */
  async function manifestBytes(): Promise<number> {
    const saved = await createResultSession(
      { result: sampleResult(), info },
      { saptoolsRoot: join(rootDir, "measure"), now: at(T0), ref: "qabc12345" },
    );
    return (await stat(saved.path)).size;
  }

  async function blockTheStore(): Promise<void> {
    await mkdir(join(rootDir, "cf-hana"), { recursive: true });
    await writeFile(resultsDir(), "blocks the result store", "utf8");
  }

  it("gives the size of the result against the storage limit", async () => {
    const bytes = await manifestBytes();
    expect(bytes).toBeLessThan(1024);

    await expect(
      createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, now: at(T0), ref: "qabc12345", maxBytes: 10 }),
    ).rejects.toThrow(
      `Could not save the result: it needs ${String(bytes)} bytes and the storage limit is 10 bytes; save fewer rows or columns`,
    );
  });

  it.each([
    [2 * 1024, 1024, /it needs 2\.\d KiB \(\d+ bytes\) and the storage limit is 1\.0 KiB \(1024 bytes\);/],
    [3 * 1024 * 1024, 2 * 1024 * 1024, /it needs 3\.0 MiB \(\d+ bytes\) and the storage limit is 2\.0 MiB \(2097152 bytes\);/],
  ])("writes %s characters against a %s-byte limit in KiB or MiB", async (characters, maxBytes, message) => {
    const large: QueryResult = { ...sampleResult(), rows: [{ ...sampleResult().rows[0], CONTENT: "x".repeat(characters) }] };

    await expect(createResultSession({ result: large, info }, { saptoolsRoot: rootDir, maxBytes })).rejects.toThrow(message);
  });

  it("names the store directory and why it could not be created", async () => {
    await blockTheStore();

    await expect(createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir })).rejects.toThrow(
      `Could not save the result: could not create the result store directory ${resultsDir()}: ` +
        "it exists and is not a directory",
    );
  });

  it.skipIf(!asUnprivilegedUser)("names the store directory and the system error", async () => {
    const parent = join(rootDir, "cf-hana");
    await mkdir(parent, { recursive: true });
    await chmod(parent, 0o500);
    try {
      await expect(createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir })).rejects.toThrow(
        `Could not save the result: could not create the result store directory ${resultsDir()}: EACCES: permission denied`,
      );
    } finally {
      await chmod(parent, 0o700);
    }
  });

  it("lets an automatic save report the reason, so the hint need not suggest a --save that fails the same way", async () => {
    const bytes = await manifestBytes();

    await expect(
      tryCreateResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, now: at(T0), ref: "qabc12345", maxBytes: 10 }),
    ).resolves.toEqual({
      saved: false,
      reason: "too-large",
      message: `it needs ${String(bytes)} bytes and the storage limit is 10 bytes; save fewer rows or columns`,
    });
    await blockTheStore();
    await expect(tryCreateResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir })).resolves.toEqual({
      saved: false,
      reason: "storage",
      message: `could not create the result store directory ${resultsDir()}: it exists and is not a directory`,
    });
  });

  it("reports a result that cannot be saved as it is as invalid", async () => {
    const result: QueryResult = {
      ...sampleResult(),
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "ID", typeName: "INTEGER" },
      ],
    };

    await expect(tryCreateResultSession({ result, info }, { saptoolsRoot: rootDir })).resolves.toEqual({
      saved: false,
      reason: "invalid",
      message: 'Saved results require unique SQL aliases; duplicate column "ID"',
    });
  });

  it("returns the session of a save that worked", async () => {
    await expect(
      tryCreateResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" }),
    ).resolves.toMatchObject({ saved: true, session: { ref: "qabc12345" } });
  });

  it("calls a result too large to write out at all too large, with the limit", async () => {
    // What V8 throws when a string would pass its length limit, about 512 MiB.
    vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
      throw new RangeError("Invalid string length");
    });

    await expect(tryCreateResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir })).resolves.toEqual({
      saved: false,
      reason: "too-large",
      message:
        "it is too large to write out, and the storage limit is 256.0 MiB (268435456 bytes); save fewer rows or columns",
    });
    await expect(readdir(rootDir)).resolves.toEqual([]);
  });

  it("names the ref directory it could not move into place, and leaves no temporary directory", async () => {
    await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" });
    const final = join(resultsDir(), "qabc12345");

    await expect(
      createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" }),
    ).rejects.toThrow(
      new RegExp(
        `^Could not save the result: could not move ${final}\\.tmp-\\d+ to ${final}: (ENOTEMPTY: directory not empty|EEXIST: file already exists)$`,
      ),
    );
    await expect(readdir(resultsDir())).resolves.toEqual(["qabc12345"]);
  });

  it.skipIf(!asUnprivilegedUser)("names a leftover temporary directory it could not remove", async () => {
    const leftover = join(resultsDir(), `qabc12345.tmp-${String(process.pid)}`);
    const locked = join(leftover, "locked");
    await mkdir(locked, { recursive: true });
    await writeFile(join(locked, "part"), "x", "utf8");
    await chmod(locked, 0o500);
    try {
      await expect(
        createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" }),
      ).rejects.toThrow(
        `Could not save the result: could not remove the leftover temporary directory ${leftover}: EACCES: permission denied`,
      );
    } finally {
      await chmod(locked, 0o700);
    }
  });
});

describe("the expiry list and show print", () => {
  it("is the expiry in effect when the manifest's own expiresAt cannot be read", async () => {
    await plant("q00000050", manifestJson({ createdAt: "2099-01-01T00:00:00.000Z", ttlMinutes: 60, expiresAt: "not-a-date" }));

    const now = at("2099-01-01T00:30:00.000Z");

    await expect(listResultSessions({ saptoolsRoot: rootDir, now })).resolves.toEqual([
      expect.objectContaining({ ref: "q00000050", expiresAt: "2099-01-01T01:00:00.000Z" }),
    ]);
    await expect(readResultSession("q00000050", { saptoolsRoot: rootDir, now })).resolves.toMatchObject({
      expiresAt: "2099-01-01T01:00:00.000Z",
    });
  });
});

describe("store errors name the path and what was being done", () => {
  it("shows the shape a saved result ref has", async () => {
    await expect(readResultSession("bogus", { saptoolsRoot: rootDir })).rejects.toThrow(
      'Invalid saved result ref "bogus": expected q followed by 8 lowercase hex digits, such as q7f3a9c2b, ' +
        "or the ref=q7f3a9c2b line that --save prints",
    );
  });

  it("names a ref it cannot find, and where to see the saved ones", async () => {
    await expect(readResultSession("q0000000d", { saptoolsRoot: rootDir })).rejects.toThrow(
      'Saved result "q0000000d" not found or expired; list the saved results with: cf-hana result list',
    );
  });

  it("names the results directory it could not list, for list, prune and clear", async () => {
    await mkdir(join(rootDir, "cf-hana"), { recursive: true });
    await writeFile(resultsDir(), "not a directory", "utf8");
    const message = `Could not list saved results in ${resultsDir()}: ENOTDIR: not a directory`;

    await expect(listResultSessions({ saptoolsRoot: rootDir })).rejects.toThrow(message);
    await expect(pruneResultSessions({ saptoolsRoot: rootDir })).rejects.toThrow(message);
    await expect(clearResultSessions({ saptoolsRoot: rootDir })).rejects.toThrow(message);
  });

  it.skipIf(!asUnprivilegedUser)("reports each saved result clear could not remove, after removing the rest", async () => {
    await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qabc12345" });
    const stuck = await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, ref: "qdef67890" });
    await chmod(stuck.directory, 0o500);
    try {
      expect(await clearResultSessions({ saptoolsRoot: rootDir })).toEqual({
        removed: 1,
        failures: [{ ref: "qdef67890", path: stuck.directory, message: "EACCES: permission denied" }],
      });
      expect(await readdir(resultsDir())).toEqual(["qdef67890"]);
    } finally {
      await chmod(stuck.directory, 0o700);
    }
  });
});

describe("result list order", () => {
  it("lists the newest session first, whatever its ref", async () => {
    for (const [ref, created] of [
      ["q30000001", "2026-09-01T00:00:00.000Z"],
      ["q30000003", "2026-09-03T00:00:00.000Z"],
      ["q30000002", "2026-09-02T00:00:00.000Z"],
    ] as const) {
      await createResultSession({ result: sampleResult(), info }, { saptoolsRoot: rootDir, now: at(created), ref });
    }

    const listed = await listResultSessions({ saptoolsRoot: rootDir, now: at("2026-09-04T00:00:00.000Z") });

    expect(listed.map((summary) => summary.ref)).toEqual(["q30000003", "q30000002", "q30000001"]);
  });

  it("lists a session whose creation time cannot be read last, and ties by ref", async () => {
    await plant("q00000040", manifestJson({ createdAt: "not-a-date", expiresAt: "2099-01-01T00:00:00.000Z" }));
    await plant("q00000042", manifestJson({ createdAt: T0, expiresAt: "2099-01-01T00:00:00.000Z" }));
    await plant("q00000041", manifestJson({ createdAt: T0, expiresAt: "2099-01-01T00:00:00.000Z" }));

    const listed = await listResultSessions({ saptoolsRoot: rootDir });

    expect(listed.map((summary) => summary.ref)).toEqual(["q00000041", "q00000042", "q00000040"]);
  });
});
