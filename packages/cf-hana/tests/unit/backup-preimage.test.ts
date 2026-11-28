import { describe, expect, it } from "vitest";

import { assertRunnableBackupSelect, buildWriteBackupPlan } from "../../src/backup-planner.js";
import { BackupRequiredError } from "../../src/errors.js";
import { maskIgnoredSqlText } from "../../src/sql-scan.js";

/**
 * The SQL HANA would actually run: comments blanked out the way every
 * scanner here (and HANA) reads them, whitespace collapsed, and none kept
 * just inside parentheses. Test inputs use no string literals, which this
 * would blank out too.
 */
function effectiveSql(sql: string | undefined): string {
  return maskIgnoredSqlText(sql ?? "")
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .trim();
}

describe("a -- comment inside a write cannot swallow part of the backup SELECT", () => {
  it("keeps the WHERE of an UPDATE whose target is followed by a -- comment", () => {
    const plan = buildWriteBackupPlan("UPDATE T -- note\nSET A = 1 WHERE ID = 1", []);

    expect(effectiveSql(plan?.selectSql)).toBe("SELECT * FROM T WHERE ID = 1");
    expect(plan?.selectSql).toBe("SELECT * FROM T -- note\nWHERE ID = 1");
    expect(plan?.selectParams).toEqual([]);
  });

  it.each(["\n", "\r", "\r\n"])(
    "keeps the WHERE of a DELETE whose target is followed by a -- comment ended by %j",
    (lineBreak) => {
      const plan = buildWriteBackupPlan(`DELETE FROM T -- c${lineBreak}WHERE ID = ?`, [1]);

      expect(effectiveSql(plan?.selectSql)).toBe("SELECT * FROM T WHERE ID = ?");
      expect(plan?.selectParams).toEqual([1]);
    },
  );

  it("ends a trailing -- comment with a line break, so nothing appended later is swallowed", () => {
    expect(buildWriteBackupPlan("DELETE FROM T WHERE ID = 1 -- bye")?.selectSql).toBe(
      "SELECT * FROM T WHERE ID = 1 -- bye\n",
    );
  });

  it("leaves a comment that already ends inside its piece as it is", () => {
    expect(buildWriteBackupPlan("DELETE FROM T WHERE ID = 1 -- one\nAND K = 2")?.selectSql).toBe(
      "SELECT * FROM T WHERE ID = 1 -- one\nAND K = 2",
    );
  });

  it.each([
    ["DELETE FROM T WHERE -- nothing to match", "DELETE backup requires a non-empty WHERE clause"],
    ["UPDATE T SET A = 1 WHERE /* none */", "UPDATE backup requires a non-empty WHERE clause"],
    ["DELETE FROM /* no table */ WHERE ID = 1", "DELETE backup requires a target table"],
  ])("refuses offline %j, whose clause holds only a comment", (sql, message) => {
    expect(() => buildWriteBackupPlan(sql)).toThrow(message);
  });

  it("does not take -- inside a string or a block comment for a line comment", () => {
    expect(buildWriteBackupPlan("UPDATE T /* -- */ SET A = 1 WHERE B = '--'")?.selectSql).toBe(
      "SELECT * FROM T /* -- */ WHERE B = '--'",
    );
  });

  it("keeps the alias of a MERGE target that is followed by a -- comment", () => {
    const plan = buildWriteBackupPlan(
      "MERGE INTO T X -- target\nUSING S ON X.ID = S.ID WHEN MATCHED THEN DELETE",
    );

    expect(effectiveSql(plan?.selectSql)).toBe(
      "SELECT X.* FROM T X WHERE EXISTS (SELECT 1 FROM S WHERE (X.ID = S.ID))",
    );
  });

  it("still finds the matched rows when only a comment follows the MERGE target", () => {
    const plan = buildWriteBackupPlan(
      "MERGE INTO T -- target\nUSING S ON T.ID = S.ID WHEN MATCHED THEN DELETE",
    );

    expect(effectiveSql(plan?.selectSql)).toBe(
      "SELECT T.* FROM T WHERE EXISTS (SELECT 1 FROM S WHERE (T.ID = S.ID))",
    );
  });

  it.each([
    "MERGE INTO T /* p */ PARTITION (1) X USING S ON X.ID = S.ID WHEN MATCHED THEN DELETE",
    "MERGE INTO T PARTITION (1) -- p\nAS X USING S ON X.ID = S.ID WHEN MATCHED THEN DELETE",
  ])("still finds the matched rows when comments surround a MERGE target's partition: %j", (sql) => {
    const plan = buildWriteBackupPlan(sql);

    expect(effectiveSql(plan?.selectSql)).toMatch(
      /^SELECT X\.\* FROM T PARTITION \(1\) (AS )?X WHERE EXISTS \(SELECT 1 FROM S WHERE \(X\.ID = S\.ID\)\)$/,
    );
  });
});

describe("MERGE pre-images that HANA can run", () => {
  it("matches no parameter of a WHEN NOT MATCHED clause written before WHEN MATCHED", () => {
    const sql =
      "MERGE INTO T USING S ON T.ID = S.ID " +
      "WHEN NOT MATCHED THEN INSERT (ID, A) VALUES (S.ID, ?) " +
      "WHEN MATCHED THEN UPDATE SET T.A = ?";

    expect(buildWriteBackupPlan(sql, ["i", "u"])).toMatchObject({
      selectSql: "SELECT T.* FROM T WHERE EXISTS (SELECT 1 FROM S WHERE (T.ID = S.ID))",
      selectParams: [],
    });
  });

  it("matches source, ON and matched-condition parameters around an earlier NOT MATCHED clause", () => {
    const sql =
      "MERGE INTO T USING (SELECT * FROM S WHERE G = ?) S ON T.ID = S.ID AND T.K = ? " +
      "WHEN NOT MATCHED THEN INSERT (ID) VALUES (?) " +
      "WHEN MATCHED AND T.A <> ? THEN UPDATE SET T.A = ?";

    expect(buildWriteBackupPlan(sql, ["g", "k", "i", "c", "u"])).toMatchObject({
      selectSql:
        "SELECT T.* FROM T WHERE EXISTS (SELECT 1 FROM (SELECT * FROM S WHERE G = ?) S " +
        "WHERE (T.ID = S.ID AND T.K = ?) AND (T.A <> ?))",
      selectParams: ["g", "k", "c"],
    });
  });

  it("copies the whole target rather than write an empty ON condition into the SELECT", () => {
    expect(
      buildWriteBackupPlan("MERGE INTO T USING S ON -- none\nWHEN MATCHED THEN DELETE"),
    ).toMatchObject({ selectSql: "SELECT * FROM T", selectParams: [] });
  });

  it.each([
    [
      "after USING",
      "MERGE INTO T USING S -- source rows\nON T.ID = S.ID WHEN MATCHED THEN DELETE",
      "SELECT T.* FROM T WHERE EXISTS (SELECT 1 FROM S WHERE (T.ID = S.ID))",
    ],
    [
      "after ON",
      "MERGE INTO T USING S ON T.ID = S.ID -- match on id\nWHEN MATCHED THEN DELETE",
      "SELECT T.* FROM T WHERE EXISTS (SELECT 1 FROM S WHERE (T.ID = S.ID))",
    ],
    [
      "after the matched AND condition",
      "MERGE INTO T USING S ON T.ID = S.ID WHEN MATCHED AND T.A = 1 -- only active\nTHEN DELETE",
      "SELECT T.* FROM T WHERE EXISTS (SELECT 1 FROM S WHERE (T.ID = S.ID) AND (T.A = 1))",
    ],
  ])("keeps the closing parentheses when a -- comment comes %s", (_where, sql, expected) => {
    const plan = buildWriteBackupPlan(sql);

    expect(effectiveSql(plan?.selectSql)).toBe(expected);
  });
});

describe("UPDATE ... FROM", () => {
  it("backs up the whole target, since its WHERE names tables only the FROM clause brings in", () => {
    expect(buildWriteBackupPlan("UPDATE T SET A = S.B FROM T, S WHERE T.ID = S.ID")).toEqual({
      operation: "update",
      statementSql: "UPDATE T SET A = S.B FROM T, S WHERE T.ID = S.ID",
      selectSql: "SELECT * FROM T",
      selectParams: [],
    });
  });

  it("matches none of the SET, FROM or WHERE parameters to the whole-target SELECT", () => {
    expect(
      buildWriteBackupPlan("UPDATE T X SET A = ? FROM T X, S WHERE X.ID = S.ID AND S.K = ?", [
        "a",
        "k",
      ]),
    ).toMatchObject({ selectSql: "SELECT * FROM T X", selectParams: [] });
  });

  it("still scopes an UPDATE whose only FROM sits inside a SET subquery", () => {
    expect(
      buildWriteBackupPlan("UPDATE T SET A = (SELECT MAX(B) FROM S) WHERE ID = ?", [7]),
    ).toMatchObject({ selectSql: "SELECT * FROM T WHERE ID = ?", selectParams: [7] });
  });

  it("still scopes an UPDATE whose WHERE has a FROM of its own", () => {
    expect(
      buildWriteBackupPlan("UPDATE T SET A = 1 WHERE A IS DISTINCT FROM ?", [2]),
    ).toMatchObject({ selectSql: "SELECT * FROM T WHERE A IS DISTINCT FROM ?", selectParams: [2] });
  });
});

describe("WITH-prefixed writes keep their CTEs in the backup SELECT", () => {
  it("keeps the CTE that a DELETE's WHERE reads, with its parameter", () => {
    const sql =
      "WITH C AS (SELECT ? AS X FROM DUMMY) DELETE FROM T WHERE ID IN (SELECT ID FROM C)";

    expect(buildWriteBackupPlan(sql, ["c"])).toEqual({
      operation: "delete",
      statementSql: sql,
      selectSql:
        "WITH C AS (SELECT ? AS X FROM DUMMY) SELECT * FROM T WHERE ID IN (SELECT ID FROM C)",
      selectParams: ["c"],
    });
  });

  it("puts CTE parameters before WHERE parameters and leaves SET parameters out", () => {
    const sql =
      "WITH C AS (SELECT ? AS X FROM DUMMY) UPDATE T SET A = ? WHERE ID IN (SELECT X FROM C) AND K = ?";

    expect(buildWriteBackupPlan(sql, ["c", "a", "k"])).toMatchObject({
      selectSql:
        "WITH C AS (SELECT ? AS X FROM DUMMY) SELECT * FROM T WHERE ID IN (SELECT X FROM C) AND K = ?",
      selectParams: ["c", "k"],
    });
  });

  it("keeps the CTE that a MERGE uses as its source", () => {
    const sql =
      "WITH SRC AS (SELECT ? AS ID FROM DUMMY) " +
      "MERGE INTO T USING SRC ON T.ID = SRC.ID WHEN MATCHED THEN DELETE";

    expect(buildWriteBackupPlan(sql, ["k"])).toMatchObject({
      operation: "merge",
      selectSql:
        "WITH SRC AS (SELECT ? AS ID FROM DUMMY) " +
        "SELECT T.* FROM T WHERE EXISTS (SELECT 1 FROM SRC WHERE (T.ID = SRC.ID))",
      selectParams: ["k"],
    });
  });

  it("keeps the CTEs of a whole-target UPSERT subquery pre-image", () => {
    expect(
      buildWriteBackupPlan("WITH C AS (SELECT ? AS ID FROM DUMMY) UPSERT T SELECT ID FROM C", [1]),
    ).toMatchObject({
      operation: "upsert",
      selectSql: "WITH C AS (SELECT ? AS ID FROM DUMMY) SELECT * FROM T",
      selectParams: [1],
    });
  });

  it("keeps a CTE list that a -- comment ends before the write keyword", () => {
    const plan = buildWriteBackupPlan(
      "WITH C AS (SELECT 1 AS X FROM DUMMY) -- ids\nDELETE FROM T WHERE ID IN (SELECT X FROM C)",
    );

    expect(effectiveSql(plan?.selectSql)).toBe(
      "WITH C AS (SELECT 1 AS X FROM DUMMY) SELECT * FROM T WHERE ID IN (SELECT X FROM C)",
    );
  });

  it.each([
    "WITH T AS (SELECT 1 AS ID FROM DUMMY) DELETE FROM T WHERE ID = 1",
    'WITH "T" AS (SELECT 1 AS ID FROM DUMMY) DELETE FROM t WHERE ID = 1',
    "WITH A AS (SELECT 1 FROM DUMMY), t (ID) AS (SELECT 2 FROM DUMMY) UPDATE T SET X = 1 WHERE ID = 1",
    "WITH T AS (SELECT 1 AS ID FROM DUMMY) MERGE INTO T USING S ON T.ID = S.ID WHEN MATCHED THEN DELETE",
    "WITH ORDERS AS (SELECT 1 FROM DUMMY) UPSERT ORDERS VALUES (1) WHERE ID = 1",
  ])("refuses %s, whose backup SELECT would read the CTE instead of the table", (sql) => {
    expect(() => buildWriteBackupPlan(sql)).toThrow(BackupRequiredError);
    expect(() => buildWriteBackupPlan(sql)).toThrow(/has the same name as the target table/);
  });

  it("allows a CTE that only shares its name with the table part of a schema-qualified target", () => {
    expect(
      buildWriteBackupPlan("WITH T AS (SELECT 1 AS ID FROM DUMMY) DELETE FROM APP.T WHERE ID = 1"),
    ).toMatchObject({
      selectSql: "WITH T AS (SELECT 1 AS ID FROM DUMMY) SELECT * FROM APP.T WHERE ID = 1",
    });
  });

  it("allows a quoted CTE name whose case differs from the unquoted target", () => {
    expect(
      buildWriteBackupPlan('WITH "t" AS (SELECT 1 AS ID FROM DUMMY) DELETE FROM T WHERE ID = 1'),
    ).toMatchObject({ operation: "delete" });
  });

  it.each([
    ["a CTE name it cannot read", "WITH 1X AS (SELECT 1 FROM DUMMY) DELETE FROM T WHERE ID = 1"],
    [
      "a target that is not a table name",
      "WITH C AS (SELECT 1 FROM DUMMY) DELETE FROM (SELECT * FROM T) WHERE ID = 1",
    ],
  ])("refuses a WITH write with %s, since a CTE could hide the target", (_case, sql) => {
    expect(() => buildWriteBackupPlan(sql)).toThrow(
      "WITH write refused: cannot check the CTE names against the write's target table",
    );
  });
});

describe("UPSERT INTO and REPLACE INTO", () => {
  it.each([
    ["REPLACE INTO T VALUES (1)", "REPLACE"],
    ["UPSERT INTO T VALUES (1) WHERE ID = 1", "UPSERT"],
    ["upsert into APP.T select * from S", "UPSERT"],
  ])("refuses %s offline instead of backing up a table named INTO", (sql, keyword) => {
    expect(() => buildWriteBackupPlan(sql)).toThrow(BackupRequiredError);
    expect(() => buildWriteBackupPlan(sql)).toThrow(
      `${keyword} INTO write refused: write ${keyword} <table> ... without INTO, ` +
        "so cf-hana can tell which table to back up",
    );
  });

  it("still backs up a table whose quoted name is INTO", () => {
    expect(buildWriteBackupPlan('UPSERT "INTO" VALUES (1) WHERE ID = 1')).toMatchObject({
      selectSql: 'SELECT * FROM "INTO" WHERE ID = 1',
    });
  });
});

describe("statement terminators", () => {
  it("leaves a ';' that only a comment follows out of the backup SELECT", () => {
    expect(buildWriteBackupPlan("DELETE FROM ORDERS WHERE ID = 1 ; -- done")).toMatchObject({
      statementSql: "DELETE FROM ORDERS WHERE ID = 1 ; -- done",
      selectSql: "SELECT * FROM ORDERS WHERE ID = 1",
    });
  });

  it.each(["; DELETE FROM ORDERS WHERE ID = 1", ";; -- lead\n DELETE FROM ORDERS WHERE ID = 1"])(
    "backs up a write that leading separators precede, %j, like its bare form",
    (sql) => {
      expect(buildWriteBackupPlan(sql)).toMatchObject({ selectSql: "SELECT * FROM ORDERS WHERE ID = 1" });
    },
  );
});

describe("final check of the backup SELECT", () => {
  it("refuses offline a write whose backup SELECT would have unbalanced parentheses", () => {
    expect(() => buildWriteBackupPlan("DELETE FROM T WHERE ID = 1)")).toThrow(BackupRequiredError);
    expect(() => buildWriteBackupPlan("DELETE FROM T WHERE ID = 1)")).toThrow(
      "DELETE write refused: the backup SELECT derived from it has unbalanced parentheses, " +
        "so it could not run; check the statement's parentheses",
    );
  });

  it("refuses a backup SELECT whose placeholder count differs from its parameter values", () => {
    expect(() => {
      assertRunnableBackupSelect("update", "SELECT * FROM T WHERE ID = ? AND K = ?", [1]);
    }).toThrow(
      "UPDATE write refused: the backup SELECT derived from it has 2 placeholder(s) " +
        "but 1 parameter value(s)",
    );
  });

  it("refuses a ')' that comes before its '('", () => {
    expect(() => {
      assertRunnableBackupSelect("merge", "SELECT * FROM T WHERE )A = 1(", []);
    }).toThrow(/MERGE write refused: .* unbalanced parentheses/);
  });

  it("ignores parentheses and placeholders in strings, quoted names and comments", () => {
    expect(() => {
      assertRunnableBackupSelect(
        "delete",
        "SELECT * FROM \"T(?\" WHERE A = ')?' /* (? */ AND B = ? -- )?\n",
        [1],
      );
    }).not.toThrow();
  });
});
