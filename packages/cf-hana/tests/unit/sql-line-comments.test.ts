import { describe, expect, it } from "vitest";

import { buildWriteBackupPlan } from "../../src/backup-planner.js";
import { applyAutoLimit, evaluateGuard } from "../../src/safety.js";
import {
  classifyStatement,
  countPlaceholders,
  firstKeyword,
  hasMultipleStatements,
} from "../../src/statements.js";
import { extractMissingObjectName } from "../../src/suggestions.js";

// HANA ends a `--` comment at a carriage return as well as at a line feed.
// Every scanner has to agree with it: text that cf-hana skips as a comment
// while HANA reads it as SQL would get past the safety guard unchecked.
const READ_ONLY = { readOnly: true, allowDestructive: false };
const DEFAULT_GUARD = { readOnly: false, allowDestructive: false };

describe("a carriage return ends a -- comment", () => {
  it("classifies the statement that follows a CR-terminated leading comment", () => {
    expect(firstKeyword(" -- note\rDELETE FROM T WHERE ID = 1")).toBe("DELETE");
    expect(classifyStatement(" -- note\rDELETE FROM T WHERE ID = 1")).toBe("dml");
  });

  it("refuses a write hidden behind a CR-terminated comment in read-only mode", () => {
    const sql = " -- \rDELETE FROM T WHERE ID IN (\nSELECT TOP 1 'none' FROM DUMMY)";

    expect(evaluateGuard(sql, READ_ONLY)).toMatchObject({ allowed: false, violation: "read-only" });
  });

  it("refuses an unscoped UPDATE hidden behind a CR-terminated comment without any flag", () => {
    const sql = " -- \rUPDATE T SET STATUS = (\nSELECT TOP 1 'x' FROM DUMMY)";

    expect(evaluateGuard(sql, DEFAULT_GUARD)).toMatchObject({
      allowed: false,
      violation: "destructive",
    });
  });

  it("treats CR LF like LF", () => {
    expect(classifyStatement(" -- note\r\nDELETE FROM T WHERE ID = 1")).toBe("dml");
  });

  it("counts a placeholder that follows a CR-terminated comment", () => {
    expect(countPlaceholders("SELECT 1 AS A -- note?\r, ? AS B FROM DUMMY")).toBe(1);
  });

  it("sees a second statement that follows a CR-terminated comment", () => {
    expect(hasMultipleStatements("SELECT 1 FROM DUMMY -- note\r; DELETE FROM T")).toBe(true);
  });

  it("appends the row cap after code that follows a CR-terminated comment", () => {
    expect(applyAutoLimit("SELECT 1 AS A -- note\r, 2 AS B FROM DUMMY", 10).sql).toBe(
      "SELECT 1 AS A -- note\r, 2 AS B FROM DUMMY LIMIT 11",
    );
  });

  it("keeps a WHERE clause that follows a CR-terminated comment in the backup select", () => {
    const plan = buildWriteBackupPlan("UPDATE T SET A = 1 -- note\rWHERE ID = 1");

    expect(plan?.selectSql).toContain("WHERE ID = 1");
  });

  it("finds the object named after a CR-terminated comment for suggestions", () => {
    expect(extractMissingObjectName("SELECT * FROM -- note\rORDERS")).toEqual({ name: "ORDERS" });
  });
});
