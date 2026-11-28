import { describe, expect, it } from "vitest";

import {
  buildCount,
  buildDelete,
  buildInsert,
  buildSelect,
  buildUpdate,
} from "../../src/builder.js";
import { QueryError } from "../../src/errors.js";
import type { SqlParam } from "../../src/types.js";

/** A filter as an untyped caller can build it: `column` is present but undefined. */
function filterWithUndefined(column: string, rest: Record<string, SqlParam> = {}): Record<string, SqlParam> {
  const where: Record<string, SqlParam> = { ...rest };
  Reflect.set(where, column, undefined);
  return where;
}

const UNDEFINED_STATUS_FILTER =
  'WHERE filter value for "STATUS" is undefined; use null to match NULL, or leave the column out';

describe("undefined filter values", () => {
  it.each([
    ["buildSelect", () => buildSelect({ schema: "APP", table: "ORDERS", where: filterWithUndefined("STATUS") })],
    ["buildCount", () => buildCount({ schema: "APP", table: "ORDERS", where: filterWithUndefined("STATUS") })],
    ["buildUpdate", () => buildUpdate("APP", "ORDERS", { NOTE: "x" }, filterWithUndefined("STATUS", { ID: 1 }))],
    ["buildDelete", () => buildDelete("APP", "ORDERS", filterWithUndefined("STATUS", { ID: 1 }))],
  ])("%s refuses one, naming the column, instead of matching nothing", (_name, build) => {
    expect(build).toThrow(QueryError);
    expect(build).toThrow(UNDEFINED_STATUS_FILTER);
  });

  it("names a column whose name needs quoting exactly as written", () => {
    expect(() => buildDelete("APP", "ORDERS", filterWithUndefined('odd "name"'))).toThrow(
      'WHERE filter value for "odd \\"name\\"" is undefined',
    );
  });
});

describe("undefined column values", () => {
  const undefinedNote =
    'value for "NOTE" is undefined; use null to write NULL, or leave the column out';

  it("buildInsert refuses one, naming the column, instead of binding it", () => {
    const insert = (): unknown => buildInsert("APP", "ORDERS", filterWithUndefined("NOTE", { ID: 1 }));
    expect(insert).toThrow(QueryError);
    expect(insert).toThrow(`INSERT ${undefinedNote}`);
  });

  it("buildUpdate refuses one, naming the column, instead of binding it", () => {
    const update = (): unknown =>
      buildUpdate("APP", "ORDERS", filterWithUndefined("NOTE", { STATUS: "x" }), { ID: 1 });
    expect(update).toThrow(QueryError);
    expect(update).toThrow(`UPDATE ${undefinedNote}`);
  });

  it("still writes null as NULL", () => {
    expect(buildInsert("APP", "ORDERS", { ID: 1, NOTE: null })).toEqual({
      sql: 'INSERT INTO "APP"."ORDERS" ("ID", "NOTE") VALUES (?, ?)',
      params: [1, null],
    });
  });
});

describe("buildSelect", () => {
  it("builds SELECT * with an equality WHERE filter", () => {
    expect(buildSelect({ schema: "APP", table: "ORDERS", where: { STATUS: "OPEN" } })).toEqual({
      sql: 'SELECT * FROM "APP"."ORDERS" WHERE "STATUS" = ?',
      params: ["OPEN"],
    });
  });

  it("projects columns and applies ORDER BY, LIMIT and OFFSET", () => {
    const built = buildSelect({
      schema: "APP",
      table: "ORDERS",
      columns: ["ID", "STATUS"],
      orderBy: ["ID"],
      limit: 10,
      offset: 5,
    });
    expect(built.sql).toBe(
      'SELECT "ID", "STATUS" FROM "APP"."ORDERS" ORDER BY "ID" LIMIT 10 OFFSET 5',
    );
    expect(built.params).toEqual([]);
  });

  it("filters a null value with IS NULL, since = NULL never matches", () => {
    expect(buildSelect({ schema: "APP", table: "ORDERS", where: { TASK: null, STATUS: "OPEN" } })).toEqual({
      sql: 'SELECT * FROM "APP"."ORDERS" WHERE "TASK" IS NULL AND "STATUS" = ?',
      params: ["OPEN"],
    });
    expect(buildCount({ schema: "APP", table: "ORDERS", where: { TASK: null } }).sql).toBe(
      'SELECT COUNT(*) AS "COUNT" FROM "APP"."ORDERS" WHERE "TASK" IS NULL',
    );
    expect(buildDelete("APP", "ORDERS", { TASK: null })).toEqual({
      sql: 'DELETE FROM "APP"."ORDERS" WHERE "TASK" IS NULL',
      params: [],
    });
  });

  it.each([
    [{ limit: Number.NaN }, "limit must be a whole number of 0 or more; received NaN"],
    [{ limit: -1 }, "limit must be a whole number of 0 or more; received -1"],
    [{ limit: 2.5 }, "limit must be a whole number of 0 or more; received 2.5"],
    [{ limit: 10, offset: -5 }, "offset must be a whole number of 0 or more; received -5"],
    [{ offset: 60 }, "offset needs a limit: HANA accepts OFFSET only after LIMIT"],
  ])("refuses the paging values %j instead of pasting them into the SQL", (paging, message) => {
    expect(() => buildSelect({ schema: "APP", table: "ORDERS", ...paging })).toThrow(message);
  });

  it("refuses a limit given as text, which would otherwise be pasted into the SQL", () => {
    const limit = "1 UNION ALL SELECT PASSWORD FROM USERS" as unknown as number;

    expect(() => buildSelect({ schema: "APP", table: "ORDERS", limit })).toThrow(
      'limit must be a whole number of 0 or more; received "1 UNION ALL SELECT PASSWORD FROM USERS"',
    );
  });
});

describe("buildCount", () => {
  it("builds a COUNT(*) statement", () => {
    expect(buildCount({ schema: "APP", table: "ORDERS" }).sql).toBe(
      'SELECT COUNT(*) AS "COUNT" FROM "APP"."ORDERS"',
    );
  });
});

describe("buildInsert", () => {
  it("builds a parameterized INSERT", () => {
    expect(buildInsert("APP", "ORDERS", { ID: 1, STATUS: "OPEN" })).toEqual({
      sql: 'INSERT INTO "APP"."ORDERS" ("ID", "STATUS") VALUES (?, ?)',
      params: [1, "OPEN"],
    });
  });

  it("rejects an INSERT with no values", () => {
    expect(() => buildInsert("APP", "ORDERS", {})).toThrow(/at least one/);
  });
});

describe("buildUpdate", () => {
  it("builds a parameterized UPDATE with values then filters", () => {
    expect(buildUpdate("APP", "ORDERS", { STATUS: "SHIPPED" }, { ID: 1 })).toEqual({
      sql: 'UPDATE "APP"."ORDERS" SET "STATUS" = ? WHERE "ID" = ?',
      params: ["SHIPPED", 1],
    });
  });

  it("rejects an UPDATE without a WHERE filter", () => {
    expect(() => buildUpdate("APP", "ORDERS", { STATUS: "X" }, {})).toThrow(/WHERE/);
  });

  it("rejects an UPDATE with no values", () => {
    expect(() => buildUpdate("APP", "ORDERS", {}, { ID: 1 })).toThrow(/at least one/);
  });
});

describe("buildDelete", () => {
  it("builds a parameterized DELETE", () => {
    expect(buildDelete("APP", "ORDERS", { ID: 1 })).toEqual({
      sql: 'DELETE FROM "APP"."ORDERS" WHERE "ID" = ?',
      params: [1],
    });
  });

  it("rejects a DELETE without a WHERE filter", () => {
    expect(() => buildDelete("APP", "ORDERS", {})).toThrow(/WHERE/);
  });
});
