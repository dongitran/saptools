import { mkdtemp, rm } from "node:fs/promises";
import type * as OsModule from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseRecentLogs } from "../../src/parser.js";
import type { ParsedLogRow } from "../../src/types.js";

const ROUTER_BODY =
  'app.example.test - [2026-04-12T02:14:48.200Z] "GET /health HTTP/1.1" 200 42 10 "-" "probe/1.0" ' +
  '"10.0.1.1:1001" "10.0.2.1:2001" x_correlationid:"corr-001" vcap_request_id:"req-001" response_time:0.001';
const ROUTER_LINE = `2026-04-12T09:14:48.20+0700 [RTR/0] OUT ${ROUTER_BODY}`;
const TARGET = {
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
  org: "sample-org",
  space: "sample",
  app: "demo-app",
};

let tempHome = "";
let stdoutChunks: string[] = [];

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-cf-logs-cli-sessions-"));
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

function sessionsDir(): string {
  return join(tempHome, ".saptools", "cf-logs-sessions");
}

function parseRouterRow(): ParsedLogRow {
  const [row] = parseRecentLogs(ROUTER_LINE);
  if (row === undefined) {
    throw new Error("Expected the router fixture to parse into a row.");
  }
  return row;
}

function createBareRow(message: string, rawBody: string): ParsedLogRow {
  return {
    id: 1,
    timestamp: "09:00:00",
    timestampRaw: "2026-04-12T09:00:00.00+0700",
    source: "APP/PROC/WEB/0",
    stream: "ERR",
    format: "text",
    level: "error",
    logger: "",
    component: "",
    org: "",
    space: "",
    host: "",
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
    rawBody,
    jsonPayload: null,
    searchableText: message.toLowerCase(),
  };
}

describe("cf-logs show", () => {
  it("prints every identifier a saved router row carries, then its message and raw body", async () => {
    const { createCompactSession } = await import("../../src/session-store.js");
    const { runShow } = await import("../../src/cli-sessions.js");
    await createCompactSession({ sessionId: "abc123ef", rows: [parseRouterRow()], target: TARGET });

    await runShow("abc123ef:1", {});

    const expectedLines = [
      "ref=abc123ef:1",
      "session=abc123ef",
      "time=2026-04-12T09:14:48.20+0700",
      "level=info",
      "source=RTR/0",
      "stream=OUT",
      "logger=rtr",
      "requestId=corr-001",
      "correlationId=corr-001",
      "vcapRequestId=req-001",
      "status=200",
      "latency=1 ms",
      ROUTER_BODY,
      ROUTER_BODY,
    ];
    expect(printed()).toBe(`${expectedLines.join("\n")}\n`);
  });

  it("omits empty identifier lines and does not double a trailing newline", async () => {
    const { createCompactSession } = await import("../../src/session-store.js");
    const { runShow } = await import("../../src/cli-sessions.js");
    await createCompactSession({
      sessionId: "bare0001",
      rows: [createBareRow("worker crashed", "worker crashed\n")],
    });

    await runShow("bare0001:1", {});

    expect(printed()).toBe(
      [
        "ref=bare0001:1",
        "session=bare0001",
        "time=2026-04-12T09:00:00.00+0700",
        "level=error",
        "source=APP/PROC/WEB/0",
        "stream=ERR",
        "worker crashed",
        "worker crashed\n",
      ].join("\n"),
    );
  });

  it("prints the ref lookup as indented JSON with --json", async () => {
    const { createCompactSession } = await import("../../src/session-store.js");
    const { runShow } = await import("../../src/cli-sessions.js");
    const session = await createCompactSession({ sessionId: "abc123ef", rows: [parseRouterRow()] });

    await runShow(" abc123ef:1 ", { json: true });

    expect(printed()).toMatch(/^\{\n {2}"ref": "abc123ef:1",\n/);
    expect(JSON.parse(printed())).toEqual({ ref: "abc123ef:1", session, row: session.rows[0] });
  });

  it("rejects an unknown session with the saved-row error and prints nothing", async () => {
    const { runShow } = await import("../../src/cli-sessions.js");

    await expect(runShow("deadbeef:1", {})).rejects.toThrow("Saved log row not found or expired.");
    expect(printed()).toBe("");
  });

  it("rejects a malformed ref unchanged", async () => {
    const { runShow } = await import("../../src/cli-sessions.js");

    await expect(runShow("not-a-ref", { json: true })).rejects.toThrow("Invalid log row ref.");
    expect(printed()).toBe("");
  });
});

describe("cf-logs session commands", () => {
  it("lists (empty) when no session has been saved", async () => {
    const { runSessionList } = await import("../../src/cli-sessions.js");

    await runSessionList({});

    expect(printed()).toBe("(empty)\n");
  });

  it("lists one tab-separated summary per session, sorted, with the target when known", async () => {
    const { createCompactSession } = await import("../../src/session-store.js");
    const { runSessionList } = await import("../../src/cli-sessions.js");
    const withoutTarget = await createCompactSession({ sessionId: "bbbb2222" });
    const targeted = await createCompactSession({
      sessionId: "aaaa1111",
      rows: [parseRouterRow()],
      target: TARGET,
    });

    await runSessionList({});

    expect(printed().split("\n")).toEqual([
      `aaaa1111\trows=1\texpiresAt=${targeted.expiresAt}\tsample-org/sample/demo-app`,
      `bbbb2222\trows=0\texpiresAt=${withoutTarget.expiresAt}`,
      "",
    ]);
  });

  it("lists session summaries as JSON with --json", async () => {
    const { createCompactSession } = await import("../../src/session-store.js");
    const { runSessionList } = await import("../../src/cli-sessions.js");
    const session = await createCompactSession({
      sessionId: "aaaa1111",
      rows: [parseRouterRow()],
      target: TARGET,
    });

    await runSessionList({ json: true });

    expect(JSON.parse(printed())).toEqual([
      {
        sessionId: "aaaa1111",
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        expiresAt: session.expiresAt,
        ttlMinutes: 60,
        rowCount: 1,
        target: TARGET,
      },
    ]);
  });

  it("prunes only expired sessions and reports the count and directory", async () => {
    const { createCompactSession, listCompactSessions } = await import("../../src/session-store.js");
    const { runSessionPrune } = await import("../../src/cli-sessions.js");
    await createCompactSession({ sessionId: "live0001" });
    await createCompactSession({
      sessionId: "gone0001",
      now: () => new Date(Date.now() - 2 * 60 * 60_000),
    });

    await runSessionPrune();

    expect(printed()).toBe(`Pruned 1 session(s) from ${sessionsDir()}\n`);
    expect((await listCompactSessions()).map((session) => session.sessionId)).toEqual(["live0001"]);
  });

  it("clears every session and reports the count and directory", async () => {
    const { createCompactSession, listCompactSessions } = await import("../../src/session-store.js");
    const { runSessionClear } = await import("../../src/cli-sessions.js");
    await createCompactSession({ sessionId: "aaaa1111" });
    await createCompactSession({ sessionId: "bbbb2222" });

    await runSessionClear();

    expect(printed()).toBe(`Cleared 2 session(s) from ${sessionsDir()}\n`);
    expect(await listCompactSessions()).toEqual([]);
  });
});
