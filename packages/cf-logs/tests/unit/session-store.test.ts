import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendCompactSessionRows,
  clearCompactSessions,
  createCompactSession,
  formatCompactRowRef,
  listCompactSessions,
  parseCompactRowRef,
  pruneExpiredCompactSessions,
  readCompactSessionRef,
} from "../../src/session-store.js";
import type { ParsedLogRow } from "../../src/types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    }),
  );
  tempDirs.length = 0;
});

async function makeSessionsDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cf-logs-sessions-"));
  tempDirs.push(dir);
  return dir;
}

function createRow(id: number, message: string): ParsedLogRow {
  return {
    id,
    timestamp: "09:00:00",
    timestampRaw: "2026-04-12T09:00:00.00+0700",
    source: "APP/PROC/WEB/0",
    stream: "OUT",
    format: "text",
    level: "info",
    logger: "unit.service",
    component: "",
    org: "",
    space: "",
    host: "app",
    method: "",
    request: message,
    status: "",
    latency: "",
    tenant: "",
    clientIp: "",
    requestId: "",
    correlationId: "",
    vcapRequestId: "",
    message,
    rawBody: message,
    jsonPayload: null,
    searchableText: message.toLowerCase(),
  };
}

describe("compact session store", () => {
  it("formats and parses row refs", () => {
    const ref = formatCompactRowRef("abc123ef", 42);

    expect(ref).toBe("abc123ef:42");
    expect(parseCompactRowRef(ref)).toEqual({ sessionId: "abc123ef", rowId: 42 });
    expect(() => parseCompactRowRef("bad-ref")).toThrow("Invalid log row ref.");
  });

  it("creates a session and reads a full row by ref", async () => {
    const sessionsDir = await makeSessionsDir();
    const session = await createCompactSession({
      sessionsDir,
      sessionId: "abc123ef",
      now: () => new Date("2026-04-12T00:00:00.000Z"),
      rows: [createRow(1, "full body content")],
      target: {
        apiEndpoint: "https://api.example.test",
        org: "neutral-org",
        space: "dev",
        app: "neutral-app",
      },
    });

    const result = await readCompactSessionRef("abc123ef:1", {
      sessionsDir,
      now: () => new Date("2026-04-12T00:30:00.000Z"),
    });

    expect(session.expiresAt).toBe("2026-04-12T01:00:00.000Z");
    expect(result.row.message).toBe("full body content");
    expect(result.session.target?.app).toBe("neutral-app");
    expect((await stat(join(sessionsDir, "abc123ef.json"))).mode & 0o777).toBe(0o600);
  });

  it("appends rows, bounds saved rows, and prunes expired sessions", async () => {
    const sessionsDir = await makeSessionsDir();
    await createCompactSession({
      sessionsDir,
      sessionId: "abc123ef",
      now: () => new Date("2026-04-12T00:00:00.000Z"),
      ttlMinutes: 60,
      rows: [createRow(1, "first")],
    });

    await appendCompactSessionRows({
      sessionsDir,
      sessionId: "abc123ef",
      now: () => new Date("2026-04-12T00:10:00.000Z"),
      logLimit: 2,
      rows: [createRow(2, "second"), createRow(3, "third")],
    });

    const activeSessions = await listCompactSessions({
      sessionsDir,
      now: () => new Date("2026-04-12T00:20:00.000Z"),
    });
    expect(activeSessions).toEqual([
      expect.objectContaining({ sessionId: "abc123ef", rowCount: 2 }),
    ]);
    await expect(
      readCompactSessionRef("abc123ef:1", {
        sessionsDir,
        now: () => new Date("2026-04-12T00:20:00.000Z"),
      }),
    ).rejects.toThrow("Saved log row not found or expired.");

    const pruned = await pruneExpiredCompactSessions({
      sessionsDir,
      now: () => new Date("2026-04-12T01:11:00.000Z"),
    });
    expect(pruned).toBe(1);
    expect(await listCompactSessions({ sessionsDir })).toEqual([]);
  });

  it("clears every compact session", async () => {
    const sessionsDir = await makeSessionsDir();
    await createCompactSession({ sessionsDir, sessionId: "abc123ef", rows: [createRow(1, "one")] });
    await createCompactSession({ sessionsDir, sessionId: "def456ab", rows: [createRow(2, "two")] });

    const removed = await clearCompactSessions({ sessionsDir });

    expect(removed).toBe(2);
    expect(await listCompactSessions({ sessionsDir })).toEqual([]);
  });

  it("prunes malformed session files without listing them", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeFile(join(sessionsDir, "abc123ef.json"), "{\"version\":2}\n", "utf8");

    const removed = await pruneExpiredCompactSessions({ sessionsDir });

    expect(removed).toBe(1);
    expect(await listCompactSessions({ sessionsDir })).toEqual([]);
  });
  it("backfills the split identifier fields on rows written before they existed", async () => {
    const sessionsDir = await makeSessionsDir();
    const legacyRow = createRow(1, "legacy");
    // Simulate a session file written by <=0.7.0: the two fields simply are not there.
    const { correlationId, vcapRequestId, ...withoutSplitIds } = legacyRow;
    const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await writeFile(
      join(sessionsDir, "legacy01.json"),
      JSON.stringify({
        version: 1,
        sessionId: "legacy01",
        createdAt: "2026-04-12T02:00:00.000Z",
        updatedAt: "2026-04-12T02:00:00.000Z",
        expiresAt,
        ttlMinutes: 60,
        rows: [withoutSplitIds],
      }),
      "utf8",
    );

    const found = await readCompactSessionRef("legacy01:1", { sessionsDir });

    expect(found.row.correlationId).toBe("");
    expect(found.row.vcapRequestId).toBe("");
    expect(found.row.message).toBe("legacy");
  });
  it("survives a session file whose rows array holds a non-object", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeFile(
      join(sessionsDir, "abcdef02.json"),
      JSON.stringify({
        version: 1,
        sessionId: "abcdef02",
        createdAt: "2026-04-12T02:00:00.000Z",
        updatedAt: "2026-04-12T02:00:00.000Z",
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        ttlMinutes: 60,
        rows: [null],
      }),
      "utf8",
    );

    // Every store command prunes first, so a throw here would take them all down.
    await expect(listCompactSessions({ sessionsDir })).resolves.toHaveLength(1);
    await expect(pruneExpiredCompactSessions({ sessionsDir })).resolves.toBe(0);
  });
});

describe("compact session store failure handling", () => {
  it("treats a sessions directory that does not exist yet as empty", async () => {
    const sessionsDir = join(await makeSessionsDir(), "not-created");

    await expect(listCompactSessions({ sessionsDir })).resolves.toEqual([]);
    await expect(pruneExpiredCompactSessions({ sessionsDir })).resolves.toBe(0);
    await expect(clearCompactSessions({ sessionsDir })).resolves.toBe(0);
  });

  it("rejects when the sessions path is not a directory", async () => {
    const sessionsDir = join(await makeSessionsDir(), "sessions-file");
    await writeFile(sessionsDir, "not a directory", "utf8");

    await expect(listCompactSessions({ sessionsDir })).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(readFile(sessionsDir, "utf8")).resolves.toBe("not a directory");
  });

  it("surfaces a session file that is not valid JSON instead of deleting it", async () => {
    const sessionsDir = await makeSessionsDir();
    const sessionPath = join(sessionsDir, "abc123ef.json");
    await writeFile(sessionPath, '{"version":1,', "utf8");

    await expect(listCompactSessions({ sessionsDir })).rejects.toThrow(SyntaxError);
    await expect(readFile(sessionPath, "utf8")).resolves.toBe('{"version":1,');
  });

  it("prunes session files whose JSON is not an object and ignores other files", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeFile(join(sessionsDir, "abc123ef.json"), "[]\n", "utf8");
    await writeFile(join(sessionsDir, "def456ab.json"), "null\n", "utf8");
    await writeFile(join(sessionsDir, "notes.txt"), "kept", "utf8");

    await expect(pruneExpiredCompactSessions({ sessionsDir })).resolves.toBe(2);
    expect(await readdir(sessionsDir)).toEqual(["notes.txt"]);
  });

  it("rejects appending to a session that has expired", async () => {
    const sessionsDir = await makeSessionsDir();
    await createCompactSession({
      sessionsDir,
      sessionId: "abc123ef",
      now: () => new Date(Date.now() - 2 * 60 * 60_000),
      rows: [createRow(1, "old")],
    });

    await expect(
      appendCompactSessionRows({ sessionsDir, sessionId: "abc123ef", rows: [createRow(2, "late")] }),
    ).rejects.toThrow("Saved log row not found or expired.");
    expect(await readdir(sessionsDir)).toEqual([]);
  });

  it("keeps a stored identifier while backfilling only the missing one", async () => {
    const sessionsDir = await makeSessionsDir();
    const { vcapRequestId, ...correlationOnly } = { ...createRow(1, "correlation only"), correlationId: "corr-legacy" };
    const { correlationId, ...vcapOnly } = { ...createRow(2, "vcap only"), vcapRequestId: "vcap-legacy" };
    await writeFile(
      join(sessionsDir, "legacy02.json"),
      JSON.stringify({
        version: 1,
        sessionId: "legacy02",
        createdAt: "2026-04-12T02:00:00.000Z",
        updatedAt: "2026-04-12T02:00:00.000Z",
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        ttlMinutes: 60,
        rows: [correlationOnly, vcapOnly],
      }),
      "utf8",
    );

    const first = await readCompactSessionRef("legacy02:1", { sessionsDir });
    const second = await readCompactSessionRef("legacy02:2", { sessionsDir });

    expect(first.row).toMatchObject({ correlationId: "corr-legacy", vcapRequestId: "" });
    expect(second.row).toMatchObject({ correlationId: "", vcapRequestId: "vcap-legacy" });
  });
});
