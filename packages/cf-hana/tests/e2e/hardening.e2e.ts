// cspell:words retarget unbackable
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  CLI_PATH,
  fakeCfTracePath,
  fakeTracePath,
  readBackupFiles,
  readFakeCfTraceEntries,
  readFakeTraceEntries,
  runCli,
  setupFakeCfBin,
} from "./helpers.js";

const SELECTOR = "eu10/example-org/space-demo/app-demo";

interface FakeEnvOptions {
  readonly apiEndpoint?: string;
  readonly failStatement?: "select" | "dml";
  readonly maxStoreBytes?: number;
  readonly multipleBindings?: boolean;
  readonly privilegeCatalog?: boolean;
  readonly ambientTargetAba?: boolean;
  readonly retargetAfterEnv?: boolean;
}

let home: string;
let fakeBinDir: string;

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "cf-hana-hardening-e2e-"));
  fakeBinDir = await setupFakeCfBin(home);
});

test.afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function fakeEnv(options: FakeEnvOptions = {}): Record<string, string> {
  return {
    HOME: home,
    CF_HANA_DRIVER: "fake",
    CF_HANA_FAKE_CF_TRACE_FILE: fakeCfTracePath(home),
    CF_HANA_FAKE_TRACE_FILE: fakeTracePath(home),
    PATH: `${fakeBinDir}:${process.env["PATH"] ?? ""}`,
    SAP_EMAIL: "user@example.com",
    SAP_PASSWORD: "secret",
    ...(options.apiEndpoint === undefined
      ? {}
      : { CF_HANA_FAKE_CF_API_ENDPOINT: options.apiEndpoint }),
    ...(options.failStatement === undefined
      ? {}
      : { CF_HANA_FAKE_FAIL_STATEMENT: options.failStatement }),
    ...(options.maxStoreBytes === undefined
      ? {}
      : { CF_HANA_FAKE_MAX_STORE_BYTES: String(options.maxStoreBytes) }),
    ...(options.multipleBindings === true
      ? { CF_HANA_FAKE_CF_MULTIPLE_BINDINGS: "1" }
      : {}),
    ...(options.privilegeCatalog === true
      ? { CF_HANA_FAKE_PRIVILEGE_CATALOG: "1" }
      : {}),
    ...(options.ambientTargetAba === true
      ? { CF_HANA_FAKE_CF_AMBIENT_TARGET_ABA: "1" }
      : {}),
    ...(options.retargetAfterEnv === true
      ? { CF_HANA_FAKE_CF_RETARGET_AFTER_ENV: "1" }
      : {}),
  };
}

test("User can back up REPLACE rows before the write runs", async () => {
  const sql = "REPLACE ORDERS VALUES (?, ?) WHERE ID = ?";
  const result = await runCli(
    ["query", SELECTOR, sql, "--param", "7", "--param", "DONE", "--param", "7"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("backup saved to");
  expect(await readFakeTraceEntries(home)).toEqual([
    { sql: "SELECT * FROM ORDERS WHERE ID = ?", paramCount: 1 },
    { sql, paramCount: 3 },
  ]);
  await expect(readBackupFiles(home)).resolves.toEqual([
    expect.objectContaining({ statement: `${sql}\n` }),
  ]);
});

test("User can back up matched MERGE rows before the write runs", async () => {
  const sql =
    "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
    "WHEN MATCHED THEN UPDATE SET target.STATUS = source.STATUS";
  const selectSql =
    "SELECT target.* FROM ORDERS target " +
    "WHERE EXISTS (SELECT 1 FROM SOURCE_ROWS source WHERE (target.ID = source.ID))";
  const result = await runCli(["query", SELECTOR, sql], fakeEnv());

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("backup saved to");
  expect(await readFakeTraceEntries(home)).toEqual([
    { sql: selectSql, paramCount: 0 },
    { sql, paramCount: 0 },
  ]);
});

test("User cannot override refusal of an unbackable MERGE", async () => {
  const sql =
    "MERGE INTO (SELECT * FROM ORDERS) target USING SOURCE_ROWS source " +
    "ON target.ID = source.ID WHEN MATCHED THEN DELETE";
  const result = await runCli(
    ["query", SELECTOR, sql, "--allow-destructive"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("trustworthy backup target");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);
  await expect(readBackupFiles(home)).resolves.toEqual([]);
});

test("User cannot run MERGE when its backup SELECT fails", async () => {
  const sql =
    "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
    "WHEN MATCHED THEN UPDATE SET target.STATUS = source.STATUS";
  const result = await runCli(["query", SELECTOR, sql], fakeEnv({ failStatement: "select" }));

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("fake driver forced SELECT failure");
  const trace = await readFakeTraceEntries(home);
  expect(trace).toHaveLength(1);
  expect(trace[0]?.sql).toContain("SELECT target.* FROM ORDERS target");
  await expect(readBackupFiles(home)).resolves.toEqual([]);
});

test("User cannot run a write when its backup exceeds the storage cap", async () => {
  const sql = "UPDATE ORDERS SET STATUS = 'DONE' WHERE ID = 7";
  const result = await runCli(["query", SELECTOR, sql], fakeEnv({ maxStoreBytes: 16 }));

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Write backup exceeds the storage limit");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([
    { sql: "SELECT * FROM ORDERS WHERE ID = 7", paramCount: 0 },
  ]);
  await expect(readBackupFiles(home)).resolves.toEqual([]);
});

test("User must approve an unconditional matched DELETE before its backed MERGE runs", async () => {
  const sql =
    "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
    "WHEN MATCHED THEN DELETE";
  const selectSql =
    "SELECT target.* FROM ORDERS target " +
    "WHERE EXISTS (SELECT 1 FROM SOURCE_ROWS source WHERE (target.ID = source.ID))";
  const blocked = await runCli(["query", SELECTOR, sql], fakeEnv());

  expect(blocked.exitCode).toBe(1);
  expect(blocked.stderr).toContain("destructive statement blocked");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);

  const allowed = await runCli(
    ["query", SELECTOR, sql, "--allow-destructive"],
    fakeEnv(),
  );
  expect(allowed.exitCode).toBe(0);
  expect(allowed.stderr).toContain("backup saved to");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([
    { sql: selectSql, paramCount: 0 },
    { sql, paramCount: 0 },
  ]);
});

test("User sees ambient target provenance on every connecting command", async () => {
  const commands: readonly (readonly string[])[] = [
    ["query", "app-demo", "SELECT 1 FROM DUMMY"],
    ["tables", "app-demo"],
    ["columns", "app-demo", "APP_SCHEMA.EXISTING_TABLE"],
    ["count", "app-demo", "APP_SCHEMA.EXISTING_TABLE"],
    ["ping", "app-demo"],
    ["info", "app-demo"],
  ];

  for (const args of commands) {
    const result = await runCli(args, fakeEnv());
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      "target eu10-005/example-org/space-demo/app-demo (resolved from ambient 'cf target'",
    );
  }
});

test("User sees an explicit label for a pinned selector", async () => {
  const result = await runCli(["query", SELECTOR, "SELECT 1 FROM DUMMY"], fakeEnv());

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain(`target ${SELECTOR} (explicit selector)`);
  expect(result.stdout.trim()).toBe("1\r\n1");
});

test("User is warned when an ambient CF region cannot be mapped", async () => {
  const result = await runCli(
    ["info", "app-demo"],
    fakeEnv({ apiEndpoint: "https://api.cf.cn99.platform.sapcloud.cn" }),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("target current/example-org/space-demo/app-demo");
  expect(result.stderr).toContain("region could not be mapped");
});

test("User cannot query through a bare selector when cf target changes mid-resolution", async () => {
  const result = await runCli(
    ["query", "app-demo", "SELECT 1 FROM DUMMY"],
    fakeEnv({ retargetAfterEnv: true }),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("CF target changed during binding discovery");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);
});

test("User cannot query through a bare selector when cf target switches A to B and back", async () => {
  const result = await runCli(
    ["query", "app-demo", "SELECT 1 FROM DUMMY"],
    fakeEnv({ ambientTargetAba: true }),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "CF env application identity did not match the resolved ambient target",
  );
  const cfTrace = await readFakeCfTraceEntries(home);
  expect(cfTrace.map((entry) => ({ kind: entry.kind, org: entry.org }))).toEqual([
    { kind: "target-read", org: "example-org" },
    { kind: "env", org: "different-org" },
    { kind: "target-read", org: "example-org" },
  ]);
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);
});

test("User still gets a hard error for ambiguous HANA bindings", async () => {
  const result = await runCli(
    ["query", "app-demo", "SELECT 1 FROM DUMMY"],
    fakeEnv({ multipleBindings: true }),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("multiple HANA bindings");
  expect(result.stderr).toContain("hana-primary");
  expect(result.stderr).toContain("hana-secondary");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);
});

test("User gets binding-specific guidance for HANA error 258 without an automatic retry", async () => {
  const sql = "SELECT * FROM APP_SCHEMA.PRIVILEGE_ERROR_CODE";
  const result = await runCli(
    ["query", "app-demo", sql, "--binding", "hana-primary"],
    fakeEnv({ multipleBindings: true }),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("insufficient privilege for schema APP_SCHEMA");
  expect(result.stderr).toContain("database user DB_USER");
  expect(result.stderr).toContain("current binding: hana-primary");
  expect(result.stderr).toContain(
    "binding hana-secondary on this app uses schema APP_SCHEMA; retry with --binding hana-secondary",
  );
  expect(result.stderr).toContain("insufficient privilege: not authorized");
  const trace = await readFakeTraceEntries(home);
  expect(trace).toEqual([{ sql: `${sql} LIMIT 101`, paramCount: 0 }]);
});

test("User gets the privilege hint when the driver omits error code 258", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM PRIVILEGE_ERROR_MESSAGE"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("insufficient privilege for schema APP_SCHEMA");
  expect(result.stderr).toContain("database user DB_USER");
});

test("User does not get privilege guidance for unrelated query failures", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM NON_PRIVILEGE_ERROR"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("fake unrelated query failure");
  expect(result.stderr).not.toContain("other HANA bindings");
  expect(result.stderr).not.toContain("whose binding has the grant");
});

test("User gets the privilege hint from catalog read commands too", async () => {
  const result = await runCli(["tables", SELECTOR], fakeEnv({ privilegeCatalog: true }));

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("insufficient privilege for schema APP_SCHEMA");
  expect(result.stderr).toContain("database user DB_USER");
});

test("User can inspect auto-saved exact values after compact output truncates", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--cell-limit", "6"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("1,sample");
  expect(result.stdout).not.toContain("ref=");
  const match = /exact values auto-saved as (q[0-9a-f]{8})/.exec(result.stderr);
  const ref = match?.[1] ?? "";
  expect(ref).not.toBe("");
  expect(result.stderr).toContain(
    `cf-hana result show ${ref} --row <r> --column <c>`,
  );
  expect(result.stderr).toContain(
    `cf-hana result export ${ref} --row <r> --column <c> --output <file>`,
  );

  const exact = await runCli(
    ["result", "show", ref, "--row", "1", "--column", "NAME", "--length", "50"],
    fakeEnv(),
  );
  expect(exact.exitCode).toBe(0);
  expect(exact.stdout).toContain("sample-row");
});

test("User can opt out of truncation-triggered result saves", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--cell-limit", "6", "--no-auto-save"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("rerun with --save or increase --cell-limit");
  expect(result.stderr).not.toContain("auto-saved as");
  const listed = await runCli(["result", "list"], fakeEnv());
  expect(listed.stdout).not.toMatch(/q[0-9a-f]{8}/);
});

test("User does not create an implicit result ref when no cell is truncated", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--cell-limit", "20"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stderr).not.toContain("compacted");
  expect(result.stderr).not.toContain("auto-saved as");
  const listed = await runCli(["result", "list"], fakeEnv());
  expect(listed.stdout).not.toMatch(/q[0-9a-f]{8}/);
});

test("User keeps compact output when an automatic save exceeds the storage cap", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--cell-limit", "6"],
    fakeEnv({ maxStoreBytes: 64 }),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("1,sample");
  expect(result.stderr).toContain("exact values were not saved: ");
  expect(result.stderr).toContain("; increase --cell-limit to show more of each cell");
  expect(result.stderr).not.toContain("rerun with --save");
  expect(result.stderr).not.toContain("auto-saved as");
  const listed = await runCli(["result", "list"], fakeEnv());
  expect(listed.stdout).not.toMatch(/q[0-9a-f]{8}/);
});

test("User keeps compact query output when an automatic save fails", async () => {
  const cfHanaRoot = join(home, ".saptools", "cf-hana");
  await mkdir(cfHanaRoot, { recursive: true });
  await writeFile(join(cfHanaRoot, "results"), "blocks result directory creation", "utf8");

  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--cell-limit", "6"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("1,sample");
  expect(result.stderr).toContain("exact values were not saved: ");
  expect(result.stderr).not.toContain("rerun with --save");
  expect(result.stderr).not.toContain("auto-saved as");
});

test("User can request lossless CSV and table query formats", async () => {
  const csv = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--format", "csv", "--cell-limit", "3"],
    fakeEnv(),
  );
  const table = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--format", "table", "--cell-limit", "3"],
    fakeEnv(),
  );

  expect(csv.exitCode).toBe(0);
  expect(csv.stdout.trim()).toBe("ID,NAME\r\n1,sample-row\r\n2,second-row");
  expect(table.exitCode).toBe(0);
  expect(table.stdout).toContain("sample-row");
  expect(table.stdout).toContain("second-row");
  expect(table.stderr).not.toContain("compacted");
});

test("User can request lossless JSON query output", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--format", "json", "--cell-limit", "3"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    { ID: 1, NAME: "sample-row" },
    { ID: 2, NAME: "second-row" },
  ]);
  expect(result.stderr).not.toContain("compacted");
});

test("User gets flat JSON for catalog names and single-column query values", async () => {
  const tables = await runCli(["tables", SELECTOR, "--format", "json-compact"], fakeEnv());
  const columns = await runCli(
    ["columns", SELECTOR, "APP_SCHEMA.EXISTING_TABLE", "--format", "json-compact"],
    fakeEnv(),
  );
  const query = await runCli(
    ["query", SELECTOR, "SELECT VALUE FROM SINGLE_COLUMN_FIXTURE", "--format", "json-compact"],
    fakeEnv(),
  );

  expect(JSON.parse(tables.stdout)).toEqual(["EXISTING_TABLE", "STATUS_ITEMS"]);
  expect(JSON.parse(columns.stdout)).toEqual(["ID", "IS_ACTIVE", "SCOPE_NAME"]);
  expect(JSON.parse(query.stdout)).toEqual(["alpha", "beta"]);
});

test("User gets row objects when JSON compact query output has multiple columns", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--format", "json-compact"],
    fakeEnv(),
  );

  expect(JSON.parse(result.stdout)).toEqual([
    { ID: 1, NAME: "sample-row" },
    { ID: 2, NAME: "second-row" },
  ]);
});

test("User keeps existing catalog JSON object keys", async () => {
  const tables = await runCli(["tables", SELECTOR, "--format", "json"], fakeEnv());
  const columns = await runCli(
    ["columns", SELECTOR, "APP_SCHEMA.EXISTING_TABLE", "--format", "json"],
    fakeEnv(),
  );

  expect(JSON.parse(tables.stdout)).toEqual([
    { SCHEMA: "APP_SCHEMA", TABLE: "EXISTING_TABLE", TYPE: "COLUMN TABLE" },
    { SCHEMA: "APP_SCHEMA", TABLE: "STATUS_ITEMS", TYPE: "ROW TABLE" },
  ]);
  // SCALE was added after the original keys, which keep their names and order.
  expect(JSON.parse(columns.stdout)).toEqual([
    { COLUMN: "ID", TYPE: "INTEGER", LENGTH: null, NULLABLE: false, POSITION: 1, SCALE: null },
    { COLUMN: "IS_ACTIVE", TYPE: "BOOLEAN", LENGTH: null, NULLABLE: true, POSITION: 2, SCALE: null },
    { COLUMN: "SCOPE_NAME", TYPE: "NVARCHAR", LENGTH: 255, NULLABLE: true, POSITION: 3, SCALE: null },
  ]);
  expect(Object.keys(JSON.parse(columns.stdout)[0] as object)).toEqual([
    "COLUMN",
    "TYPE",
    "LENGTH",
    "NULLABLE",
    "POSITION",
    "SCALE",
  ]);
});

test("User sees exact JSON shapes in query and catalog help", async () => {
  const query = await runCli(["query", "--help"], fakeEnv());
  const tables = await runCli(["tables", "--help"], fakeEnv());
  const columns = await runCli(["columns", "--help"], fakeEnv());

  expect(query.stdout).toContain("default SELECT: compact CSV");
  expect(query.stdout).toContain("--format json: [{COLUMN: value, ...}]");
  expect(tables.stdout).toContain("[{SCHEMA,TABLE,TYPE}]");
  expect(columns.stdout).toContain("[{COLUMN,TYPE,LENGTH,NULLABLE,POSITION,SCALE}]");
  expect(tables.stdout).toContain("json-compact: [TABLE, ...]");
  expect(columns.stdout).toContain("json-compact: [COLUMN, ...]");
});

test("User gets invalid format errors before any database statement runs", async () => {
  const query = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--format", "xml"],
    fakeEnv(),
  );
  const tables = await runCli(["tables", SELECTOR, "--format", "xml"], fakeEnv());

  expect(query.exitCode).toBe(1);
  expect(tables.exitCode).toBe(1);
  expect(query.stderr).toContain("Invalid --format");
  expect(tables.stderr).toContain("Invalid --format");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);
});

test("User cannot combine structured query output with result refs or writes", async () => {
  const saved = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--format", "json", "--save"],
    fakeEnv(),
  );
  const write = await runCli(
    ["query", SELECTOR, "DELETE FROM ITEMS WHERE ID = 1", "--format", "json"],
    fakeEnv(),
  );

  expect(saved.exitCode).toBe(1);
  expect(saved.stderr).toContain("--save cannot be combined with --format");
  expect(write.exitCode).toBe(1);
  expect(write.stderr).toContain("--format is only available for SELECT/WITH statements");
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);
  await expect(readBackupFiles(home)).resolves.toEqual([]);
});

test("User keeps a saved result that cf-hana cannot read, and prune says so", async () => {
  // The unit tests cover `result prune`'s reporting against a mocked store;
  // this is the only test that exercises it through the real binary and a real
  // on-disk store, which is what catches a wrong stdout/stderr split.
  const results = join(home, ".saptools", "cf-hana", "results");
  const body = {
    info: {
      selector: "placeholder/org/space/app",
      appName: "app",
      host: "db.example.internal",
      schema: "S",
      role: "runtime",
      driver: "fake",
      credentialSource: "live",
    },
    result: {
      columns: [{ name: "ID", typeName: "INTEGER" }],
      rows: [[{ kind: "number", value: 1 }]],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 1,
    },
  };
  const plant = async (ref: string, overrides: Record<string, unknown>): Promise<string> => {
    const directory = join(results, ref);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const manifest = join(directory, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        version: 1,
        ref,
        createdAt: "2026-09-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        ttlMinutes: 10_080,
        ...body,
        ...overrides,
      }),
      "utf8",
    );
    return manifest;
  };

  const newerFormat = await plant("q00000002", { version: 2 });
  await plant("q00000004", { expiresAt: "2020-01-01T00:00:00.000Z" });

  const pruned = await runCli(["result", "prune"], fakeEnv());

  expect(pruned.exitCode).toBe(0);
  // Only the expired session goes; the newer-format one is reported, not deleted.
  expect(pruned.stdout.trim()).toBe("removed=1");
  expect(pruned.stderr).toContain("left in place");
  await expect(readFile(newerFormat, "utf8")).resolves.toContain('"version":2');

  const shown = await runCli(["result", "show", "q00000002"], fakeEnv());
  expect(shown.exitCode).toBe(1);
  expect(shown.stderr).toContain("not in a format this version of cf-hana understands");
});

test("User gets table suggestions for HANA Cloud's missing-object wording", async () => {
  const result = await runCli(["query", SELECTOR, "SELECT * FROM STATUS_ITEMS_ARCHIVE"], fakeEnv());

  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Did you mean:\n  APP_SCHEMA.STATUS_ITEMS (TABLE)");
});

test("User gets the LOB hint for HANA Cloud's LOB ORDER BY error", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM LOB_CLOUD_ORDER ORDER BY LOG_CONTENT"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("TO_VARCHAR(<column>)");
});

test("User keeps a trailing hint clause valid when the automatic row cap applies", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM ORDERS WITH HINT(IGNORE_PLAN_CACHE)"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(0);
  await expect(readFakeTraceEntries(home)).resolves.toEqual([
    { sql: "SELECT * FROM ORDERS LIMIT 101 WITH HINT(IGNORE_PLAN_CACHE)", paramCount: 0 },
  ]);
});

test("User is refused a read-only violation before any Cloud Foundry lookup", async () => {
  const write = await runCli(
    [
      "query",
      SELECTOR,
      "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
      "--param",
      "DONE",
      "--param",
      "7",
      "--read-only",
    ],
    fakeEnv(),
  );
  const call = await runCli(["query", "app-demo", "CALL REFRESH_TOTALS()", "--read-only"], fakeEnv());

  expect(write.exitCode).toBe(1);
  expect(write.stderr).toContain("read-only mode blocks DML");
  expect(call.exitCode).toBe(1);
  expect(call.stderr).toContain("read-only mode only permits SELECT/WITH statements");
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
  await expect(readFakeTraceEntries(home)).resolves.toEqual([]);
});

test("User sees the CLI flags and the available choices for an ambiguous or unknown binding", async () => {
  const ambiguous = await runCli(["info", "app-demo"], fakeEnv({ multipleBindings: true }));
  const unknownName = await runCli(
    ["info", "app-demo", "--binding", "hana-third"],
    fakeEnv({ multipleBindings: true }),
  );
  const unknownIndex = await runCli(
    ["info", "app-demo", "--binding-index", "5"],
    fakeEnv({ multipleBindings: true }),
  );

  expect(ambiguous.exitCode).toBe(1);
  expect(ambiguous.stderr).toContain("--binding <name> or --binding-index <n>");
  expect(unknownName.stderr).toContain(
    'No HANA binding named "hana-third"; available: 0 hana-primary (schema APP_SCHEMA), ' +
      "1 hana-secondary (schema APP_SCHEMA)",
  );
  expect(unknownIndex.stderr).toContain("No HANA binding at index 5; valid indexes: 0-1");
});

test("User cannot pass a binding name and an index that select different bindings", async () => {
  const conflicting = await runCli(
    ["info", "app-demo", "--binding", "hana-primary", "--binding-index", "1"],
    fakeEnv({ multipleBindings: true }),
  );
  const agreeing = await runCli(
    ["info", "app-demo", "--binding", "hana-secondary", "--binding-index", "1"],
    fakeEnv({ multipleBindings: true }),
  );

  expect(conflicting.exitCode).toBe(1);
  expect(conflicting.stderr).toContain(
    'HANA binding name "hana-primary" and index 1 select different bindings',
  );
  expect(agreeing.exitCode).toBe(0);
  expect(agreeing.stdout).toContain("binding            hana-secondary");
});

test("User sees which HANA binding info resolved and which others exist", async () => {
  const result = await runCli(
    ["info", "app-demo", "--binding", "hana-secondary"],
    fakeEnv({ multipleBindings: true }),
  );

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("binding            hana-secondary\n");
  expect(result.stdout).toContain(
    "bindings           0 hana-primary (schema APP_SCHEMA), 1 hana-secondary (schema APP_SCHEMA)",
  );
});

test("User sees no binding list for an app with a single HANA binding", async () => {
  const result = await runCli(["info", "app-demo"], fakeEnv());

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("binding            hana-primary");
  expect(result.stdout).not.toContain("bindings ");
});

test("User sees a backup refusal first for a write whose shape cannot be determined", async () => {
  const result = await runCli(
    ["query", SELECTOR, "WITH X AS (SELECT 1 A FROM DUMMY), SELECT * FROM X"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("WITH write refused: cannot determine the statement's real trailing keyword");
  expect(result.stderr).not.toContain("destructive statement blocked");
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User gets headers and a case hint instead of a DML message for empty catalog listings", async () => {
  const tables = await runCli(["tables", SELECTOR, "app_schema"], fakeEnv());
  const tablesCsv = await runCli(["tables", SELECTOR, "app_schema", "--format", "csv"], fakeEnv());
  const columns = await runCli(["columns", SELECTOR, "APP_SCHEMA.existing_table"], fakeEnv());

  expect(tables.exitCode).toBe(0);
  expect(tables.stdout).toContain("SCHEMA | TABLE | TYPE");
  expect(tables.stdout).not.toContain("row(s) affected");
  expect(tables.stderr).toContain('no tables visible in schema "app_schema"');
  expect(tables.stderr).toContain('did you mean "APP_SCHEMA"?');
  expect(tablesCsv.stdout).toBe("SCHEMA,TABLE,TYPE\n");
  expect(columns.exitCode).toBe(0);
  expect(columns.stdout).toContain("COLUMN | TYPE | LENGTH | NULLABLE | POSITION");
  expect(columns.stdout).not.toContain("row(s) affected");
  expect(columns.stderr).toContain('no table, view or synonym "existing_table" visible in schema "APP_SCHEMA"');
  expect(columns.stderr).toContain("Did you mean:\n  APP_SCHEMA.EXISTING_TABLE (TABLE)");
});

test("User keeps the ping line shape while the first statement's connect time moves to stderr", async () => {
  const result = await runCli(["ping", SELECTOR], fakeEnv());

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toMatch(/^OK {2}hana\.example\.internal {2}schema=APP_SCHEMA {2}\d+ms\n$/);
  expect(result.stderr).toMatch(/cf-hana: first statement, including opening the connection: \d+ms\n/);
  await expect(readFakeTraceEntries(home)).resolves.toEqual([
    { sql: "SELECT 1 FROM DUMMY", paramCount: 0 },
    { sql: "SELECT 1 FROM DUMMY", paramCount: 0 },
  ]);
});

test("User is told read-only mode refuses a statement before its parameter count matters", async () => {
  const write = await runCli(
    ["query", SELECTOR, "DELETE FROM ORDERS WHERE ID = ?", "--read-only"],
    fakeEnv(),
  );
  const call = await runCli(["query", SELECTOR, "CALL REFRESH_TOTALS(?)", "--read-only"], fakeEnv());
  const read = await runCli(["query", SELECTOR, "SELECT * FROM ORDERS WHERE ID = ?", "--read-only"], fakeEnv());

  expect(write.stderr).toContain("read-only mode blocks DML statements");
  expect(call.stderr).toContain("read-only mode only permits SELECT/WITH statements");
  expect(read.stderr).toContain("SQL expects 1 bound parameter(s) but received 0 value(s)");
  for (const result of [write, call, read]) {
    expect(result.exitCode).toBe(1);
  }
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User gets a plain error for blank input before any Cloud Foundry call", async () => {
  const emptySql = await runCli(["query", SELECTOR, "", "--read-only"], fakeEnv());
  const commentOnly = await runCli(["query", SELECTOR, "  /* nothing */  ", "--read-only"], fakeEnv());
  const blankSchema = await runCli(["tables", SELECTOR, " "], fakeEnv());
  const blankBinding = await runCli(["info", SELECTOR, "--binding", ""], fakeEnv());

  expect(emptySql.stderr).toContain("cf-hana: the SQL statement is empty");
  expect(commentOnly.stderr).toContain("cf-hana: the SQL statement is empty");
  expect(blankSchema.stderr).toContain(
    "cf-hana: the schema name is empty; leave it out to use the binding's schema",
  );
  expect(blankBinding.stderr).toContain("cf-hana: --binding needs a binding name");
  for (const result of [emptySql, commentOnly, blankSchema, blankBinding]) {
    expect(result.exitCode).toBe(1);
  }
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User sees the full parameter count of a write whose WITH clause has placeholders too", async () => {
  const result = await runCli(
    ["query", SELECTOR, "WITH C AS (SELECT ? AS X FROM DUMMY) DELETE FROM ORDERS WHERE ID = ?", "--param", "a"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("SQL expects 2 bound parameter(s) but received 1 value(s)");
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User is told when a FOR JSON or FOR XML document runs without the row cap", async () => {
  const uncapped = await runCli(["query", SELECTOR, "SELECT * FROM ORDERS FOR JSON"], fakeEnv());
  const capped = await runCli(["query", SELECTOR, "SELECT * FROM ORDERS LIMIT 5 FOR JSON"], fakeEnv());
  const disabled = await runCli(
    ["query", SELECTOR, "SELECT * FROM ORDERS FOR XML", "--no-auto-limit"],
    fakeEnv(),
  );

  expect(uncapped.exitCode).toBe(0);
  expect(uncapped.stderr).toContain(
    "FOR JSON/FOR XML output is not row-capped; add LIMIT <n> before FOR JSON/FOR XML to bound it",
  );
  expect(capped.stderr).not.toContain("not row-capped");
  expect(disabled.stderr).not.toContain("not row-capped");
});

test("User selecting same-named columns gets every value and is told how they were renamed", async () => {
  const sql = "SELECT A.ID, B.ID FROM DUPLICATE_COLUMNS_FIXTURE A, DUPLICATE_COLUMNS_FIXTURE B";

  const json = await runCli(["query", SELECTOR, sql, "--read-only", "--format", "json"], fakeEnv());
  const compact = await runCli(["query", SELECTOR, sql, "--read-only"], fakeEnv());

  expect(json.exitCode).toBe(0);
  expect(JSON.parse(json.stdout)).toEqual([{ ID: "a-1", ID_2: "b-1" }]);
  expect(compact.stdout).toBe("ID,ID_2\r\na-1,b-1\n");
  for (const result of [json, compact]) {
    expect(result.stderr).toContain(
      "cf-hana: columns with the same name were renamed so no value is lost: ID -> ID_2. " +
        "Use AS aliases to choose the names.",
    );
  }
});

test("User gets a one-line error, not a stack trace, when the driver fails outside the statement", async () => {
  const result = await runCli(
    ["query", SELECTOR, "SELECT * FROM UNCAUGHT_DRIVER_FAILURE", "--read-only"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("cf-hana: unexpected error: fake driver socket failure\n");
  expect(result.stderr).not.toMatch(/^\s+at /m);
});

test("User interrupting a run with an explicit selector leaves no temporary CF login behind", async () => {
  const tmp = join(home, "tmp");
  await mkdir(tmp);
  const loginDirs = async (): Promise<readonly string[]> =>
    (await readdir(tmp)).filter((name) => name.startsWith("saptools-cf-hana-"));
  const child = spawn("node", [CLI_PATH, "info", SELECTOR], {
    env: {
      ...process.env,
      SAPTOOLS_AUTO_UPDATE: "off",
      ...fakeEnv(),
      TMPDIR: tmp,
      CF_HANA_FAKE_CF_ENV_DELAY_MS: "4000",
    },
  });
  const ended = new Promise<string | number | null>((resolve) => {
    child.on("close", (code, signal) => {
      resolve(signal ?? code);
    });
  });

  await expect.poll(loginDirs).toHaveLength(1);
  child.kill("SIGINT");

  await expect(ended).resolves.toBe("SIGINT");
  await expect(loginDirs()).resolves.toEqual([]);
});

test("User whose output reader stops early still gets the requested write and its real exit code", async () => {
  const child = spawn("node", [CLI_PATH, "query", SELECTOR, "UPDATE ORDERS SET STATUS = 'DONE' WHERE ID = 7"], {
    env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off", ...fakeEnv() },
  });
  // Close stderr before the first notice, as `2>&1 | head -1` would after one line.
  child.stderr.destroy();
  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });

  expect(exitCode).toBe(0);
  await expect(readFakeTraceEntries(home)).resolves.toEqual([
    { sql: "SELECT * FROM ORDERS WHERE ID = 7", paramCount: 0 },
    { sql: "UPDATE ORDERS SET STATUS = 'DONE' WHERE ID = 7", paramCount: 0 },
  ]);
});

test("User whose output reader stops early sees a failing statement exit non-zero", async () => {
  const child = spawn("node", [CLI_PATH, "query", SELECTOR, "UPDATE ORDERS SET STATUS = 'DONE' WHERE ID = 7"], {
    env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off", ...fakeEnv({ failStatement: "dml" }) },
  });
  child.stderr.destroy();
  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });

  expect(exitCode).toBe(1);
});

test("User piping query output into a reader that stops early gets a quiet exit, not a crash", async () => {
  const child = spawn("node", [CLI_PATH, "query", SELECTOR, "SELECT * FROM ITEMS", "--read-only", "--format", "csv"], {
    env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off", ...fakeEnv() },
  });
  // Close the read end before the CLI writes, as `| head -c 0` would.
  child.stdout.destroy();
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });

  expect(stderr).not.toContain("EPIPE");
  expect(stderr).not.toContain("Unhandled 'error' event");
  expect(exitCode).toBe(0);
});
