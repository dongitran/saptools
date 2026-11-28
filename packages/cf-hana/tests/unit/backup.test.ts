// cspell:words unpartitioned
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildWriteBackupPlan,
  cfHanaBackupRoot,
  writeSqlBackup,
} from "../../src/backup.js";
import type { SqlBackupWriteInput } from "../../src/backup.js";
import { BackupRequiredError } from "../../src/errors.js";

const BACKUP_SUFFIX = "[0-9a-f]{8}";

let rootDir: string;

function fixedNow(): Date {
  return new Date(Date.UTC(2026, 5, 23, 12, 0, 0));
}

function sampleBackupInput(
  overrides: Partial<SqlBackupWriteInput> = {},
): SqlBackupWriteInput {
  return {
    operation: "update",
    statementSql: "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
    result: {
      rows: [{ ID: 1, STATUS: "OPEN" }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "STATUS", typeName: "NVARCHAR" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 3,
    },
    ...overrides,
  };
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "cf-hana-backup-"));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("write backup planning", () => {
  it("reports the full parameter count, WITH-clause placeholders included, when it does not match", () => {
    expect(() =>
      buildWriteBackupPlan("WITH C AS (SELECT ? AS X FROM DUMMY) DELETE FROM ORDERS WHERE ID = ?", ["a"]),
    ).toThrow("SQL expects 2 bound parameter(s) but received 1 value(s)");
  });

  it("derives a SELECT for UPDATE and keeps only WHERE parameters", () => {
    expect(
      buildWriteBackupPlan("UPDATE ORDERS SET STATUS = ? WHERE ID = ?", ["DONE", 7]),
    ).toEqual({
      operation: "update",
      statementSql: "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
      selectSql: "SELECT * FROM ORDERS WHERE ID = ?",
      selectParams: [7],
    });
  });

  it("derives a SELECT for DELETE", () => {
    expect(buildWriteBackupPlan("DELETE FROM ORDERS WHERE STATUS = ?", ["OPEN"])).toEqual({
      operation: "delete",
      statementSql: "DELETE FROM ORDERS WHERE STATUS = ?",
      selectSql: "SELECT * FROM ORDERS WHERE STATUS = ?",
      selectParams: ["OPEN"],
    });
  });

  it("ignores keyword-like text in strings, comments, and quoted identifiers", () => {
    const plan = buildWriteBackupPlan(
      'UPDATE "ORDER SET" SET NOTE = ?, NAME = \'where\' /* where */ WHERE "ID" = ?',
      ["note", 3],
    );
    expect(plan).toMatchObject({
      operation: "update",
      selectSql: 'SELECT * FROM "ORDER SET" WHERE "ID" = ?',
      selectParams: [3],
    });
  });

  it("uses the top-level WHERE when SET expressions contain nested WHERE clauses", () => {
    const plan = buildWriteBackupPlan(
      "UPDATE ORDERS SET TOTAL = (SELECT COUNT(*) FROM ITEMS WHERE ORDER_ID = ?) WHERE ID = ?",
      [42, 7],
    );
    expect(plan).toMatchObject({
      operation: "update",
      selectSql: "SELECT * FROM ORDERS WHERE ID = ?",
      selectParams: [7],
    });
  });

  it("backs up the whole target when an allowed write has no WHERE", () => {
    expect(buildWriteBackupPlan("DELETE FROM ORDERS", [])).toMatchObject({
      operation: "delete",
      selectSql: "SELECT * FROM ORDERS",
      selectParams: [],
    });
  });

  it("removes a long contiguous run of trailing statement terminators", () => {
    const sql = `DELETE FROM ORDERS${";".repeat(20_000)}  `;
    expect(buildWriteBackupPlan(sql)).toMatchObject({
      operation: "delete",
      statementSql: "DELETE FROM ORDERS",
      selectSql: "SELECT * FROM ORDERS",
    });
  });

  it("preserves a whitespace-separated semicolon that has nothing real after it", () => {
    expect(buildWriteBackupPlan("DELETE FROM ORDERS ; ;")).toMatchObject({
      statementSql: "DELETE FROM ORDERS ;",
    });
  });

  it("refuses (rather than silently including) real content following a long run of semicolons", () => {
    // This SQL string used to be accepted here (trimStatementSql only strips
    // a *trailing* run of semicolons, so mid-string ones like these survive
    // it) - but "X" is genuine, non-whitespace content sitting after a real
    // top-level ';', which is exactly the shape the multi-statement guard
    // now refuses regardless of whether that content happens to parse as a
    // recognizable SQL statement on its own.
    const sql = `UPDATE ORDERS SET STATUS = 1 ${";".repeat(20_000)}X`;
    expect(() => buildWriteBackupPlan(sql)).toThrow(BackupRequiredError);
  });

  it("derives a SELECT for UPSERT with a WHERE clause", () => {
    expect(
      buildWriteBackupPlan("UPSERT ORDERS VALUES (?, ?) WHERE ID = ?", [7, "DONE", 7]),
    ).toEqual({
      operation: "upsert",
      statementSql: "UPSERT ORDERS VALUES (?, ?) WHERE ID = ?",
      selectSql: "SELECT * FROM ORDERS WHERE ID = ?",
      selectParams: [7],
    });
  });

  it("derives a SELECT for UPSERT with an explicit column list", () => {
    expect(
      buildWriteBackupPlan(
        "UPSERT APP.ORDERS (ID, STATUS) VALUES (?, ?) WHERE ID = ?",
        [7, "DONE", 7],
      ),
    ).toEqual({
      operation: "upsert",
      statementSql: "UPSERT APP.ORDERS (ID, STATUS) VALUES (?, ?) WHERE ID = ?",
      selectSql: "SELECT * FROM APP.ORDERS WHERE ID = ?",
      selectParams: [7],
    });
  });

  it("backs up the whole UPSERT target when no WHERE clause is provided", () => {
    expect(buildWriteBackupPlan("UPSERT ORDERS VALUES (?, ?)", [7, "DONE"])).toEqual({
      operation: "upsert",
      statementSql: "UPSERT ORDERS VALUES (?, ?)",
      selectSql: "SELECT * FROM ORDERS",
      selectParams: [],
    });
  });

  it("derives a SELECT for REPLACE with the same grammar as UPSERT", () => {
    expect(
      buildWriteBackupPlan(
        "REPLACE APP.ORDERS (ID, STATUS) VALUES (?, ?) WHERE ID = ?",
        [7, "DONE", 7],
      ),
    ).toEqual({
      operation: "replace",
      statementSql: "REPLACE APP.ORDERS (ID, STATUS) VALUES (?, ?) WHERE ID = ?",
      selectSql: "SELECT * FROM APP.ORDERS WHERE ID = ?",
      selectParams: [7],
    });
  });

  it("backs up the whole REPLACE target for WITH PRIMARY KEY", () => {
    expect(buildWriteBackupPlan("REPLACE ORDERS VALUES (?, ?) WITH PRIMARY KEY", [7, "DONE"]))
      .toEqual({
        operation: "replace",
        statementSql: "REPLACE ORDERS VALUES (?, ?) WITH PRIMARY KEY",
        selectSql: "SELECT * FROM ORDERS",
        selectParams: [],
      });
  });

  it("backs up the whole UPSERT or REPLACE target for subquery forms", () => {
    expect(buildWriteBackupPlan("UPSERT ORDERS SELECT ID, STATUS FROM SOURCE_ROWS", [])).toEqual({
      operation: "upsert",
      statementSql: "UPSERT ORDERS SELECT ID, STATUS FROM SOURCE_ROWS",
      selectSql: "SELECT * FROM ORDERS",
      selectParams: [],
    });
    expect(buildWriteBackupPlan("REPLACE ORDERS SELECT ID, STATUS FROM SOURCE_ROWS", []))
      .toEqual({
        operation: "replace",
        statementSql: "REPLACE ORDERS SELECT ID, STATUS FROM SOURCE_ROWS",
        selectSql: "SELECT * FROM ORDERS",
        selectParams: [],
      });
  });

  it("uses the unpartitioned base target as a conservative REPLACE pre-image", () => {
    expect(
      buildWriteBackupPlan(
        "REPLACE APP.ORDERS PARTITION (1) (ID, STATUS) VALUES (?, ?)",
        [7, "DONE"],
      ),
    ).toMatchObject({
      operation: "replace",
      selectSql: "SELECT * FROM APP.ORDERS",
      selectParams: [],
    });
  });

  it("derives an exact matched-row pre-image for MERGE INTO", () => {
    const sql =
      "MERGE INTO APP.ORDERS AS target " +
      "USING (SELECT ID, STATUS FROM SOURCE_ROWS WHERE GROUP_ID = ?) AS source " +
      "ON target.ID = source.ID AND target.TENANT = ? " +
      "WHEN MATCHED AND target.STATE = ? THEN UPDATE SET target.STATUS = ? " +
      "WHEN NOT MATCHED THEN INSERT (ID, STATUS) VALUES (?, ?)";

    expect(buildWriteBackupPlan(sql, [4, "TENANT", "OPEN", "DONE", 7, "NEW"]))
      .toEqual({
        operation: "merge",
        statementSql: sql,
        selectSql:
          "SELECT target.* FROM APP.ORDERS AS target " +
          "WHERE EXISTS (SELECT 1 FROM " +
          "(SELECT ID, STATUS FROM SOURCE_ROWS WHERE GROUP_ID = ?) AS source " +
          "WHERE (target.ID = source.ID AND target.TENANT = ?) " +
          "AND (target.STATE = ?))",
        selectParams: [4, "TENANT", "OPEN"],
      });
  });

  it("backs up matched MERGE DELETE rows", () => {
    const sql =
      "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
      "WHEN MATCHED THEN DELETE";
    expect(buildWriteBackupPlan(sql)).toMatchObject({
      operation: "merge",
      selectSql:
        "SELECT target.* FROM ORDERS target " +
        "WHERE EXISTS (SELECT 1 FROM SOURCE_ROWS source WHERE (target.ID = source.ID))",
      selectParams: [],
    });
  });

  it("falls back to a whole-target MERGE pre-image when matched clauses are ambiguous", () => {
    const sql =
      "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
      "WHEN MATCHED THEN UPDATE SET target.STATUS = source.STATUS " +
      "WHEN MATCHED THEN DELETE";
    expect(buildWriteBackupPlan(sql)).toMatchObject({
      operation: "merge",
      selectSql: "SELECT * FROM ORDERS",
      selectParams: [],
    });
  });

  it("does not back up insert-only MERGE or MERGE DELTA statements", () => {
    expect(
      buildWriteBackupPlan(
        "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
          "WHEN NOT MATCHED THEN INSERT (ID) VALUES (source.ID)",
      ),
    ).toBeUndefined();
    expect(buildWriteBackupPlan("MERGE DELTA OF ORDERS")).toBeUndefined();
  });

  it("refuses a modifying MERGE whose base target is ambiguous", () => {
    expect(() =>
      buildWriteBackupPlan(
        "MERGE INTO (SELECT * FROM ORDERS) target USING SOURCE_ROWS source " +
          "ON target.ID = source.ID WHEN MATCHED THEN DELETE",
      ),
    ).toThrow(/cannot derive a trustworthy backup target/i);
  });

  it("returns undefined for non-write statements", () => {
    expect(buildWriteBackupPlan("SELECT * FROM ORDERS", [])).toBeUndefined();
  });

  it("rejects unsupported DELETE syntax", () => {
    expect(() => buildWriteBackupPlan("DELETE ORDERS WHERE ID = ?", [1])).toThrow(
      /DELETE FROM/,
    );
  });

  describe("WITH-prefixed writes", () => {
    // The backup SELECT keeps the CTE list: the write's WHERE (or MERGE
    // source) can read a CTE, and without the list that name would read a
    // real table of the same name instead, or fail on HANA.
    it("keeps the CTE list in front of a WITH-prefixed DELETE's backup SELECT", () => {
      expect(
        buildWriteBackupPlan(
          "WITH x AS (SELECT 1 FROM DUMMY) DELETE FROM ORDERS WHERE STATUS = ?",
          ["OPEN"],
        ),
      ).toEqual({
        operation: "delete",
        // The audit-trail statementSql keeps the full original, WITH included.
        statementSql: "WITH x AS (SELECT 1 FROM DUMMY) DELETE FROM ORDERS WHERE STATUS = ?",
        selectSql: "WITH x AS (SELECT 1 FROM DUMMY) SELECT * FROM ORDERS WHERE STATUS = ?",
        selectParams: ["OPEN"],
      });
    });

    it("keeps the CTE list in front of a WITH-prefixed UPDATE's backup SELECT", () => {
      expect(
        buildWriteBackupPlan(
          "WITH x AS (SELECT 1 FROM DUMMY) UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
          ["DONE", 7],
        ),
      ).toMatchObject({
        operation: "update",
        selectSql: "WITH x AS (SELECT 1 FROM DUMMY) SELECT * FROM ORDERS WHERE ID = ?",
        selectParams: [7],
      });
    });

    it("keeps the CTE list in front of a WITH-prefixed UPSERT's backup SELECT", () => {
      expect(
        buildWriteBackupPlan(
          "WITH x AS (SELECT 1 FROM DUMMY) UPSERT ORDERS VALUES (?, ?) WHERE ID = ?",
          [7, "DONE", 7],
        ),
      ).toMatchObject({
        operation: "upsert",
        selectSql: "WITH x AS (SELECT 1 FROM DUMMY) SELECT * FROM ORDERS WHERE ID = ?",
        selectParams: [7],
      });
    });

    it("derives the exact matched-row pre-image for a WITH-prefixed MERGE INTO", () => {
      // The MERGE builder locates its INTO/DELTA branch by an absolute token
      // position (token[1]), which only lines up when the string it reads
      // starts at MERGE, so the CTE list is cut off before that builder runs
      // and put back in front of the SELECT it returns.
      const mergeSql =
        "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
        "WHEN MATCHED THEN DELETE";
      const withSql = `WITH x AS (SELECT 1 FROM DUMMY) ${mergeSql}`;
      const plainPlan = buildWriteBackupPlan(mergeSql);
      const withPlan = buildWriteBackupPlan(withSql);

      expect(withPlan?.operation).toBe("merge");
      expect(withPlan?.selectSql).toBe(
        `WITH x AS (SELECT 1 FROM DUMMY) ${plainPlan?.selectSql ?? "<no plain plan>"}`,
      );
      expect(withPlan?.selectParams).toEqual(plainPlan?.selectParams);
      expect(withPlan?.statementSql).toBe(withSql);
    });

    it("resolves the real keyword past multiple CTE definitions and keeps them all", () => {
      const withPlan = buildWriteBackupPlan(
        "WITH a AS (SELECT 1 FROM DUMMY), b AS (SELECT 2 FROM DUMMY) " +
          "DELETE FROM ORDERS WHERE STATUS = ?",
        ["OPEN"],
      );
      expect(withPlan).toMatchObject({
        operation: "delete",
        selectSql:
          "WITH a AS (SELECT 1 FROM DUMMY), b AS (SELECT 2 FROM DUMMY) " +
          "SELECT * FROM ORDERS WHERE STATUS = ?",
        selectParams: ["OPEN"],
      });
    });

    it("keeps a CTE placeholder's value, in front of the WHERE values", () => {
      const plan = buildWriteBackupPlan(
        "WITH x AS (SELECT * FROM T2 WHERE Y = ?) DELETE FROM ORDERS WHERE ID = ?",
        ["cte-value", 7],
      );
      expect(plan).toMatchObject({
        operation: "delete",
        selectSql: "WITH x AS (SELECT * FROM T2 WHERE Y = ?) SELECT * FROM ORDERS WHERE ID = ?",
        selectParams: ["cte-value", 7],
      });
    });

    it("does not produce a backup plan for a WITH-prefixed INSERT, matching plain INSERT", () => {
      expect(
        buildWriteBackupPlan("WITH x AS (SELECT 1 FROM DUMMY) INSERT INTO T VALUES (1)", [1]),
      ).toBeUndefined();
    });

    it("returns undefined for a WITH-led read, matching plain SELECT", () => {
      expect(
        buildWriteBackupPlan("WITH x AS (SELECT 1 FROM DUMMY) SELECT * FROM x"),
      ).toBeUndefined();
    });

    it("derives a correct backup plan for a quoted-CTE-name write, matching its unquoted equivalent", () => {
      expect(
        buildWriteBackupPlan(
          'WITH "x" AS (SELECT 1 FROM DUMMY) DELETE FROM ORDERS WHERE STATUS = ?',
          ["OPEN"],
        ),
      ).toEqual({
        operation: "delete",
        statementSql: 'WITH "x" AS (SELECT 1 FROM DUMMY) DELETE FROM ORDERS WHERE STATUS = ?',
        selectSql: 'WITH "x" AS (SELECT 1 FROM DUMMY) SELECT * FROM ORDERS WHERE STATUS = ?',
        selectParams: ["OPEN"],
      });
    });

    it("refuses (rather than silently skipping) the backup for a genuinely unparseable WITH-led statement", () => {
      // Deliberately broader than the quoted-name fix above: any WITH-list
      // this parser cannot resolve at all - for whatever reason - must
      // refuse outright instead of silently proceeding with no safety net,
      // even though this specific input isn't known to be a write.
      expect(() => buildWriteBackupPlan("WITH not even close to a real CTE list", [])).toThrow(
        BackupRequiredError,
      );
    });
  });

  describe("multi-statement guard", () => {
    it("refuses a genuine second statement smuggled after a scoped write", () => {
      expect(() =>
        buildWriteBackupPlan("DELETE FROM t WHERE id=1; DROP TABLE other"),
      ).toThrow(BackupRequiredError);
    });

    it("refuses before its own param-arity/keyword-search logic ever scans the smuggled tail", () => {
      // If this ran after the existing keyword-search logic, the DELETE
      // builder would fold "; DROP TABLE other" straight into the derived
      // backup SELECT's WHERE clause text. Confirms the multi-statement
      // check runs first and stops all of that - no plan is ever built, and
      // the bound parameter for the first statement's placeholder does not
      // trigger a confusing arity error first.
      expect(() =>
        buildWriteBackupPlan("DELETE FROM t WHERE id=?; DROP TABLE other", ["1"]),
      ).toThrow(BackupRequiredError);
    });

    it("refuses even for a statement that is not itself a write, since backupWriteStatement is called unconditionally", () => {
      expect(() =>
        buildWriteBackupPlan("SELECT 1 FROM DUMMY; SELECT 2 FROM DUMMY"),
      ).toThrow(BackupRequiredError);
    });

    it("does not refuse a routine-body definition despite its internal semicolons", () => {
      expect(
        buildWriteBackupPlan("CREATE PROCEDURE my_proc AS BEGIN DECLARE x INT; END;"),
      ).toBeUndefined();
    });

    it("the thrown message does not reuse the WITH-refused wording", () => {
      let thrown: unknown;
      try {
        buildWriteBackupPlan("DELETE FROM t WHERE id=1; DROP TABLE other");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(BackupRequiredError);
      expect((thrown as Error).message).not.toMatch(/WITH write refused/);
      expect((thrown as Error).message).toMatch(/one SQL statement per call/);
    });
  });
});

describe("writeSqlBackup", () => {
  it("writes one statement file and one CSV file under the backup root", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");
    const record = await writeSqlBackup(
      sampleBackupInput({ selector: "eu10/example-org/space-demo/app-demo" }),
      {
        now: fixedNow(),
        saptoolsRoot,
      },
    );

    expect(record.directory).toBe(join(cfHanaBackupRoot(saptoolsRoot), "202606"));
    expect(dirname(record.backupPath)).toBe(record.directory);
    // The random suffix keeps two backups of the same selector and millisecond apart.
    expect(basename(record.backupPath)).toMatch(
      new RegExp(
        `^eu10-example-org-space-demo-app-demo-update-2026-06-23T120000000Z-${BACKUP_SUFFIX}\\.sql$`,
      ),
    );
    expect(basename(record.statementPath)).toBe(
      basename(record.backupPath).replace(/\.sql$/, ".statement.sql"),
    );
    expect(basename(record.metadataPath)).toBe(
      basename(record.backupPath).replace(/\.sql$/, ".json"),
    );
    expect(extname(record.backupPath)).toBe(".sql");
    await expect(readFile(record.statementPath, "utf8")).resolves.toBe(
      "UPDATE ORDERS SET STATUS = ? WHERE ID = ?\n",
    );
    await expect(readFile(record.backupPath, "utf8")).resolves.toBe(
      "ID,STATUS\r\n1,OPEN",
    );
    await expect(readFile(record.metadataPath, "utf8")).resolves.toContain(
      "eu10/example-org/space-demo/app-demo",
    );
    expect(record.rowCount).toBe(1);
  });

  it("creates private backup directories and files", async () => {
    const record = await writeSqlBackup(sampleBackupInput(), {
      now: fixedNow(),
      saptoolsRoot: join(rootDir, ".saptools"),
    });

    expect((await stat(record.directory)).mode & 0o777).toBe(0o700);
    await expect(Promise.all([
      stat(record.statementPath),
      stat(record.backupPath),
      stat(record.metadataPath),
    ])).resolves.toEqual([
      expect.objectContaining({ mode: expect.any(Number) }),
      expect.objectContaining({ mode: expect.any(Number) }),
      expect.objectContaining({ mode: expect.any(Number) }),
    ]);
    for (const path of [record.statementPath, record.backupPath, record.metadataPath]) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses an oversized backup before creating local files", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");
    await expect(
      writeSqlBackup(sampleBackupInput(), {
        now: fixedNow(),
        saptoolsRoot,
        maxBytes: 10,
      }),
    ).rejects.toThrow(/backup exceeds the storage limit/i);
    await expect(stat(cfHanaBackupRoot(saptoolsRoot))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
