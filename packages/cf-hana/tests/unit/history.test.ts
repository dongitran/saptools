import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendSqlHistory,
  cfHanaHistoryDirectory,
  sqlHistoryFilePath,
} from "../../src/history.js";
import type { SqlHistoryEntryInput } from "../../src/history.js";

let rootDir: string;

/** Noon UTC, so the date is the same in every time zone the suite may run in. */
function fixedNow(): Date {
  return new Date("2026-06-23T12:00:00.000Z");
}

function sampleEntry(overrides: Partial<SqlHistoryEntryInput> = {}): SqlHistoryEntryInput {
  return {
    version: "0.1.4",
    operation: "query",
    selector: "eu10/example-org/space-demo/app-demo",
    appName: "app-demo",
    schema: "APP_SCHEMA",
    role: "runtime",
    statement: "select",
    sql: "SELECT * FROM ORDERS WHERE ID = ?",
    paramCount: 1,
    rowCount: 1,
    truncated: false,
    elapsedMs: 12,
    ...overrides,
  };
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "cf-hana-history-"));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("SQL history", () => {
  it("builds the dated history path under the cf-hana histories folder", () => {
    const saptoolsRoot = join(rootDir, ".saptools");

    expect(cfHanaHistoryDirectory(saptoolsRoot)).toBe(
      join(saptoolsRoot, "cf-hana", "histories"),
    );
    expect(sqlHistoryFilePath(fixedNow(), saptoolsRoot)).toBe(
      join(saptoolsRoot, "cf-hana", "histories", "2026-06-23.jsonl"),
    );
  });

  it("appends JSONL entries without parameter values or result rows", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");
    const entry = await appendSqlHistory(sampleEntry(), {
      now: fixedNow(),
      saptoolsRoot,
    });

    const raw = await readFile(sqlHistoryFilePath(fixedNow(), saptoolsRoot), "utf8");
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;

    expect(entry.at).toBe(fixedNow().toISOString());
    expect(parsed).toMatchObject({
      selector: "eu10/example-org/space-demo/app-demo",
      appName: "app-demo",
      schema: "APP_SCHEMA",
      operation: "query",
      statement: "select",
      sql: "SELECT * FROM ORDERS WHERE ID = ?",
      paramCount: 1,
      rowCount: 1,
    });
    expect(parsed["params"]).toBeUndefined();
    expect(parsed["rows"]).toBeUndefined();
    expect(raw).not.toContain("hidden-parameter-value");
  });

  it("deletes dated history files older than five days and keeps unrelated files", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");
    const historyDir = cfHanaHistoryDirectory(saptoolsRoot);

    await mkdir(historyDir, { recursive: true });
    await writeFile(join(historyDir, "2026-06-17.jsonl"), "{}\n", "utf8");
    await writeFile(join(historyDir, "2026-06-18.jsonl"), "{}\n", "utf8");
    await writeFile(join(historyDir, "notes.txt"), "keep\n", "utf8");

    await appendSqlHistory(sampleEntry(), {
      now: fixedNow(),
      saptoolsRoot,
    });

    await expect(readdir(historyDir)).resolves.toEqual(
      expect.arrayContaining(["2026-06-18.jsonl", "2026-06-23.jsonl", "notes.txt"]),
    );
    await expect(readdir(historyDir)).resolves.not.toContain("2026-06-17.jsonl");
  });
});

describe("SQL history dates are UTC dates, like each entry's at", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    // 05:00 on June 24 in Tokyo, still June 23 in UTC.
    ["Asia/Tokyo", "2026-06-23T20:00:00.000Z", "2026-06-23.jsonl"],
    // 20:00 on June 23 in Los Angeles, already June 24 in UTC.
    ["America/Los_Angeles", "2026-06-24T03:00:00.000Z", "2026-06-24.jsonl"],
  ])("names the file in %s by the UTC date of %s", async (timeZone, at, fileName) => {
    vi.stubEnv("TZ", timeZone);
    const saptoolsRoot = join(rootDir, ".saptools");

    const entry = await appendSqlHistory(sampleEntry(), { now: new Date(at), saptoolsRoot });

    expect(entry.at).toBe(at);
    expect(sqlHistoryFilePath(new Date(at), saptoolsRoot)).toBe(join(cfHanaHistoryDirectory(saptoolsRoot), fileName));
    await expect(readdir(cfHanaHistoryDirectory(saptoolsRoot))).resolves.toEqual([fileName]);
  });

  it("counts the five days of retention in UTC days, and still prunes files an older version named", async () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    const saptoolsRoot = join(rootDir, ".saptools");
    const historyDir = cfHanaHistoryDirectory(saptoolsRoot);
    await mkdir(historyDir, { recursive: true });
    // Names an older, local-date version could have written: the same pattern, so retention still finds them.
    await writeFile(join(historyDir, "2026-06-17.jsonl"), "{}\n", "utf8");
    await writeFile(join(historyDir, "2026-06-18.jsonl"), "{}\n", "utf8");

    // June 23 in UTC, June 24 in Tokyo: counting Tokyo days would already delete June 18.
    await appendSqlHistory(sampleEntry(), { now: new Date("2026-06-23T20:00:00.000Z"), saptoolsRoot });

    await expect(readdir(historyDir).then((files) => [...files].sort())).resolves.toEqual([
      "2026-06-18.jsonl",
      "2026-06-23.jsonl",
    ]);
  });
});

describe("appending to a history file", () => {
  async function linesOf(path: string): Promise<readonly string[]> {
    return (await readFile(path, "utf8")).split("\n");
  }

  it("starts a new line when the file does not end with one, instead of gluing the entry to the last line", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");
    const path = sqlHistoryFilePath(fixedNow(), saptoolsRoot);
    await mkdir(cfHanaHistoryDirectory(saptoolsRoot), { recursive: true });
    await writeFile(path, '{"sql":"SELECT 1 FROM DUMMY"}', "utf8");

    await appendSqlHistory(sampleEntry(), { now: fixedNow(), saptoolsRoot });

    const lines = await linesOf(path);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('{"sql":"SELECT 1 FROM DUMMY"}');
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ sql: "SELECT * FROM ORDERS WHERE ID = ?" });
    expect(lines[2]).toBe("");
  });

  it("adds no blank line to a file that already ends with one", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");
    const path = sqlHistoryFilePath(fixedNow(), saptoolsRoot);

    await appendSqlHistory(sampleEntry({ sql: "SELECT 1 FROM DUMMY" }), { now: fixedNow(), saptoolsRoot });
    await appendSqlHistory(sampleEntry({ sql: "SELECT 2 FROM DUMMY" }), { now: fixedNow(), saptoolsRoot });

    const lines = await linesOf(path);
    expect(lines).toHaveLength(3);
    expect(lines.slice(0, 2).map((line) => (JSON.parse(line) as { readonly sql: string }).sql)).toEqual([
      "SELECT 1 FROM DUMMY",
      "SELECT 2 FROM DUMMY",
    ]);
  });

  it("creates the file private to its owner", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");

    await appendSqlHistory(sampleEntry(), { now: fixedNow(), saptoolsRoot });

    expect((await stat(sqlHistoryFilePath(fixedNow(), saptoolsRoot))).mode & 0o777).toBe(0o600);
    expect((await stat(cfHanaHistoryDirectory(saptoolsRoot))).mode & 0o777).toBe(0o700);
  });
});
