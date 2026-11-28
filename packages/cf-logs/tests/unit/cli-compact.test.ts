import { mkdtemp, rm } from "node:fs/promises";
import type * as OsModule from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseRecentLogs } from "../../src/parser.js";
import type { AppendRuntimeEvent, CfSessionInput, ParsedLogRow } from "../../src/types.js";

const SESSION: CfSessionInput = {
  region: "ap10",
  email: "operator@example.test",
  password: "credential-placeholder",
  org: "sample-org",
  space: "sample",
};
const LINES = [
  "2026-04-12T09:00:00.00+0700 [APP/PROC/WEB/0] OUT first entry",
  "2026-04-12T09:00:01.00+0700 [APP/PROC/WEB/0] OUT second entry",
  "2026-04-12T09:00:02.00+0700 [APP/PROC/WEB/0] ERR third entry failed",
];
const ROW_1_TEXT = "#1 09:00:00 info APP logger=app message=first entry";
const ROW_2_TEXT = "#2 09:00:01 info APP logger=app message=second entry";
const ROW_3_TEXT = "#3 09:00:02 error APP stream=ERR logger=app message=third entry failed";

let tempHome = "";
let stdoutChunks: string[] = [];

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-cf-logs-cli-compact-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof OsModule>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
  stdoutChunks = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array): boolean => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

function printed(): string {
  return stdoutChunks.join("");
}

function parseRows(lines: readonly string[] = LINES): readonly ParsedLogRow[] {
  return parseRecentLogs(lines.join("\n"));
}

function createAppendEvent(rows: readonly ParsedLogRow[]): AppendRuntimeEvent {
  return {
    type: "append",
    appName: "demo-app",
    lines: LINES,
    state: { appName: "demo-app", runningInstances: 1, rawText: LINES.join("\n"), rows },
  };
}

function createSnapshot(rows: readonly ParsedLogRow[]): {
  readonly appName: string;
  readonly fetchedAt: string;
  readonly rows: readonly ParsedLogRow[];
  readonly truncated: boolean;
} {
  return { appName: "demo-app", fetchedAt: "2026-04-12T02:00:03.000Z", rows, truncated: true };
}

describe("compact snapshot documents", () => {
  it("builds a ref-less document with the default message cap and saves nothing without --save", async () => {
    const { buildSnapshotCompactDocument } = await import("../../src/cli-compact.js");
    const { listCompactSessions } = await import("../../src/session-store.js");
    const rows = parseRows([...LINES, `2026-04-12T09:00:03.00+0700 [APP/PROC/WEB/0] OUT ${"x".repeat(620)}`]);

    const document = await buildSnapshotCompactDocument(SESSION, createSnapshot(rows), {});

    expect(document).toMatchObject({
      appName: "demo-app",
      generatedAt: "2026-04-12T02:00:03.000Z",
      truncated: true,
      rowCount: 4,
    });
    expect(document.rows.map((row) => row.ref)).toEqual([undefined, undefined, undefined, undefined]);
    expect(document.rows[3]?.message).toHaveLength(500);
    expect(await listCompactSessions()).toEqual([]);
  });

  it("saves the newest rows within --log-limit and links only those rows to refs", async () => {
    const { buildSnapshotCompactDocument } = await import("../../src/cli-compact.js");
    const { listCompactSessions, readCompactSessionRef } = await import("../../src/session-store.js");

    const document = await buildSnapshotCompactDocument(SESSION, createSnapshot(parseRows()), {
      save: true,
      logLimit: 2,
      compactTtlMinutes: 5,
      compactMessageLimit: 12,
    });

    const sessions = await listCompactSessions();
    expect(sessions).toHaveLength(1);
    const [saved] = sessions;
    const sessionId = saved?.sessionId ?? "";
    expect(sessionId).toMatch(/^[0-9a-f]{8}$/);
    expect(saved).toMatchObject({
      rowCount: 2,
      ttlMinutes: 5,
      target: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
    });
    expect(Date.parse(saved?.expiresAt ?? "") - Date.parse(saved?.createdAt ?? "")).toBe(5 * 60_000);
    expect(document.rows.map((row) => row.ref)).toEqual([undefined, `${sessionId}:2`, `${sessionId}:3`]);
    expect(document.rows.map((row) => row.message)).toEqual(["first entry", "second entry", "third ent..."]);
    expect((await readCompactSessionRef(`${sessionId}:3`)).row.message).toBe("third entry failed");
  });

  it("saves every row for the default TTL when --save has no limits", async () => {
    const { buildSnapshotCompactDocument } = await import("../../src/cli-compact.js");
    const { listCompactSessions } = await import("../../src/session-store.js");

    const document = await buildSnapshotCompactDocument(SESSION, createSnapshot(parseRows()), { save: true });

    const [saved] = await listCompactSessions();
    const sessionId = saved?.sessionId ?? "";
    expect(saved).toMatchObject({ rowCount: 3, ttlMinutes: 60 });
    expect(document.rows.map((row) => row.ref)).toEqual([`${sessionId}:1`, `${sessionId}:2`, `${sessionId}:3`]);
  });
});

describe("compact stream sessions", () => {
  it("does not create a session unless --save is set", async () => {
    const { createCompactStreamSession } = await import("../../src/cli-compact.js");
    const { listCompactSessions } = await import("../../src/session-store.js");

    await expect(createCompactStreamSession(SESSION, "demo-app", { json: true })).resolves.toBeUndefined();
    expect(await listCompactSessions()).toEqual([]);
  });

  it("creates an empty session for the app with the default TTL", async () => {
    const { createCompactStreamSession } = await import("../../src/cli-compact.js");

    const session = await createCompactStreamSession(
      { ...SESSION, apiEndpoint: "https://api.example.test" },
      "demo-app",
      { save: true },
    );

    expect(session).toMatchObject({
      ttlMinutes: 60,
      rows: [],
      target: { apiEndpoint: "https://api.example.test", org: "sample-org", space: "sample", app: "demo-app" },
    });
  });
});

describe("compact stream appends", () => {
  it("prints only rows newer than the last emitted id as compact text", async () => {
    const { printCompactAppendRows } = await import("../../src/cli-compact.js");

    const result = await printCompactAppendRows(createAppendEvent(parseRows()), {}, undefined, 1);

    expect(result).toEqual({ emittedCount: 2, lastRowId: 3 });
    expect(printed()).toBe(`${ROW_2_TEXT}\n${ROW_3_TEXT}\n`);
  });

  it("emits one JSON line within the row budget and saves the emitted rows for refs", async () => {
    const { createCompactStreamSession, printCompactAppendRows } = await import("../../src/cli-compact.js");
    const { listCompactSessions } = await import("../../src/session-store.js");
    const compactSession = await createCompactStreamSession(SESSION, "demo-app", { save: true });
    const sessionId = compactSession?.sessionId ?? "";

    const result = await printCompactAppendRows(
      createAppendEvent(parseRows()),
      { json: true },
      compactSession,
      0,
      2,
    );

    expect(result).toEqual({ emittedCount: 2, lastRowId: 2 });
    expect(printed().split("\n")).toHaveLength(2);
    expect(JSON.parse(printed())).toEqual({
      type: "rows",
      appName: "demo-app",
      rows: [
        { id: 1, time: "09:00:00", level: "info", source: "APP", logger: "app", message: "first entry", ref: `${sessionId}:1` },
        { id: 2, time: "09:00:01", level: "info", source: "APP", logger: "app", message: "second entry", ref: `${sessionId}:2` },
      ],
    });
    expect((await listCompactSessions()).map((session) => session.rowCount)).toEqual([2]);
  });

  it("only links rows that the bounded session still holds", async () => {
    const { createCompactStreamSession, printCompactAppendRows } = await import("../../src/cli-compact.js");
    const compactSession = await createCompactStreamSession(SESSION, "demo-app", { save: true, logLimit: 2 });
    const sessionId = compactSession?.sessionId ?? "";

    const result = await printCompactAppendRows(
      createAppendEvent(parseRows()),
      { logLimit: 2 },
      compactSession,
      0,
    );

    expect(result).toEqual({ emittedCount: 3, lastRowId: 3 });
    expect(printed()).toBe(
      [
        ROW_1_TEXT,
        `#2 09:00:01 info APP ref=${sessionId}:2 logger=app message=second entry`,
        `#3 09:00:02 error APP ref=${sessionId}:3 stream=ERR logger=app message=third entry failed`,
        "",
      ].join("\n"),
    );
  });

  it("prints and saves nothing once the row budget is spent or no new rows arrived", async () => {
    const { createCompactStreamSession, printCompactAppendRows } = await import("../../src/cli-compact.js");
    const { listCompactSessions } = await import("../../src/session-store.js");
    const compactSession = await createCompactStreamSession(SESSION, "demo-app", { save: true });
    const event = createAppendEvent(parseRows());

    await expect(printCompactAppendRows(event, {}, compactSession, 0, 0)).resolves.toEqual({ emittedCount: 0 });
    await expect(printCompactAppendRows(event, {}, compactSession, 3)).resolves.toEqual({ emittedCount: 0 });

    expect(printed()).toBe("");
    expect((await listCompactSessions()).map((session) => session.rowCount)).toEqual([0]);
  });
});
