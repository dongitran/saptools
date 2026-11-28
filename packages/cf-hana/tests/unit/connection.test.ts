// cspell:words SMALLDECIMAL
import { inspect } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectionConfig } from "../../src/connection.js";
import { Connection } from "../../src/connection.js";
import { DestructiveStatementError, ReadOnlyViolationError } from "../../src/errors.js";
import type { QueryOptions } from "../../src/types.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import type { FakeResponder } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

async function openConn(responder: FakeResponder, overrides?: Partial<ConnectionConfig>) {
  const driver = new FakeHanaDriver(responder);
  const connection = await Connection.open(driver, sampleConnectionConfig(overrides));
  return { driver, connection };
}

describe("Connection", () => {
  it("runs a SELECT and returns typed rows", async () => {
    const { connection } = await openConn(() => ({
      rows: [{ ID: 1, NAME: "Alice" }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "NAME", typeName: "NVARCHAR" },
      ],
    }));
    const result = await connection.query("SELECT * FROM ORDERS");
    expect(result.statement).toBe("select");
    expect(result.rows).toEqual([{ ID: 1, NAME: "Alice" }]);
    expect(result.rowCount).toBe(1);
  });

  it("normalizes HANA BOOLEAN cells to JavaScript booleans", async () => {
    const { connection } = await openConn(() => ({
      rows: [{ ID: 1, ACTIVE: 1, DELETED: 0, PUBLISHED: "1", ARCHIVED: "0", COUNT: 0 }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "ACTIVE", typeName: "BOOLEAN" },
        { name: "DELETED", typeName: "BOOLEAN" },
        { name: "PUBLISHED", typeName: "BOOLEAN" },
        { name: "ARCHIVED", typeName: "BOOLEAN" },
        { name: "COUNT", typeName: "INTEGER" },
      ],
    }));

    const result = await connection.query(
      "SELECT ID, ACTIVE, DELETED, PUBLISHED, ARCHIVED, COUNT FROM ORDERS",
    );

    expect(result.rows).toEqual([
      { ID: 1, ACTIVE: true, DELETED: false, PUBLISHED: true, ARCHIVED: false, COUNT: 0 },
    ]);
  });

  it("renders floating DECIMAL values in plain decimal notation", async () => {
    // hdb prints floating decimals (CDS Decimal without precision, SMALLDECIMAL) in exponent form.
    const { connection } = await openConn(() => ({
      rows: [
        { THRESHOLD: "8e+1", RATE: "5e-1", DELTA: "-4.275e+1", ZERO: "0e+0", FIXED: "123.4500" },
      ],
      columns: [
        { name: "THRESHOLD", typeName: "DECIMAL" },
        { name: "RATE", typeName: "DECIMAL" },
        { name: "DELTA", typeName: "DECIMAL" },
        { name: "ZERO", typeName: "DECIMAL" },
        { name: "FIXED", typeName: "DECIMAL" },
      ],
    }));

    const result = await connection.query("SELECT THRESHOLD, RATE, DELTA, ZERO, FIXED FROM RULES");

    expect(result.rows).toEqual([
      { THRESHOLD: "80", RATE: "0.5", DELTA: "-42.75", ZERO: "0", FIXED: "123.4500" },
    ]);
  });

  it("leaves exponent-looking text in non-DECIMAL columns untouched", async () => {
    const { connection } = await openConn(() => ({
      rows: [{ CODE: "8e+1", SCORE: 1.5 }],
      columns: [
        { name: "CODE", typeName: "NVARCHAR" },
        { name: "SCORE", typeName: "DOUBLE" },
      ],
    }));

    const result = await connection.query("SELECT CODE, SCORE FROM RULES");

    expect(result.rows).toEqual([{ CODE: "8e+1", SCORE: 1.5 }]);
  });

  it("runs a DML statement and reports affected rows", async () => {
    const { connection } = await openConn(() => ({ affectedRows: 4 }));
    const result = await connection.execute("UPDATE ORDERS SET S = ? WHERE ID = ?", ["X", 1]);
    expect(result.statement).toBe("dml");
    expect(result.rowCount).toBe(4);
  });

  it("fetches one extra row and clips a truncated SELECT", async () => {
    const { driver, connection } = await openConn(
      () => ({
        rows: [{ ID: 1 }, { ID: 2 }, { ID: 3 }],
        columns: [{ name: "ID", typeName: "INTEGER" }],
      }),
      { autoLimit: 2 },
    );
    const result = await connection.query("SELECT * FROM ORDERS");
    expect(driver.connections[0]?.execCalls[0]?.sql).toContain("LIMIT 3");
    expect(result.rows).toEqual([{ ID: 1 }, { ID: 2 }]);
    expect(result.rowCount).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it("does not flag truncation when exactly the requested rows exist", async () => {
    const { connection } = await openConn(
      () => ({
        rows: [{ ID: 1 }, { ID: 2 }],
        columns: [{ name: "ID", typeName: "INTEGER" }],
      }),
      { autoLimit: 2 },
    );

    const result = await connection.query("SELECT * FROM ORDERS");

    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(false);
  });

  it.each([0, -1, 2.5, Number.MAX_SAFE_INTEGER])("rejects the API auto-limit %d, saying what it accepts", async (autoLimit) => {
    const { connection } = await openConn(() => ({}));
    await expect(connection.query("SELECT * FROM ORDERS", [], { autoLimit })).rejects.toMatchObject({
      code: "CONFIG",
      message: `autoLimit must be a whole number from 1 to 9007199254740990; received ${String(autoLimit)}`,
    });
  });

  it("accepts the largest API auto-limit it names", async () => {
    const { driver, connection } = await openConn(() => ({}));

    await connection.query("SELECT * FROM ORDERS", [], { autoLimit: 9_007_199_254_740_990 });

    expect(driver.connections[0]?.execCalls[0]?.sql).toBe("SELECT * FROM ORDERS LIMIT 9007199254740991");
  });

  it("rejects a parameter-count mismatch", async () => {
    const { connection } = await openConn(() => ({}));
    await expect(connection.query("SELECT * FROM T WHERE A = ?", [])).rejects.toThrow(
      /expects 1/,
    );
  });

  it("refuses a statement the guard blocks as such, before its parameter count matters", async () => {
    const { connection } = await openConn(() => ({}), { readOnly: true });

    await expect(connection.query("DELETE FROM T WHERE ID = ?")).rejects.toBeInstanceOf(ReadOnlyViolationError);
  });

  it("blocks DML in read-only mode", async () => {
    const { connection } = await openConn(() => ({}), { readOnly: true });
    await expect(connection.execute("INSERT INTO T VALUES (1)")).rejects.toBeInstanceOf(
      ReadOnlyViolationError,
    );
  });

  it("blocks destructive statements unless allowed", async () => {
    const { connection } = await openConn(() => ({}));
    await expect(connection.execute("DROP TABLE T")).rejects.toBeInstanceOf(
      DestructiveStatementError,
    );
  });

  it("permits destructive statements when allowDestructive is set", async () => {
    const { connection } = await openConn(() => ({ affectedRows: 0 }), {
      allowDestructive: true,
    });
    await expect(connection.execute("DROP TABLE T")).resolves.toMatchObject({
      statement: "ddl",
    });
  });

  it("times out a slow statement", async () => {
    const { connection } = await openConn(() => ({ delayMs: 200 }), { queryTimeoutMs: 20 });
    await expect(connection.query("SELECT 1 FROM DUMMY")).rejects.toThrow(/timed out/);
  });

  it("drops the connection at once when a statement times out, so the server stops it", async () => {
    const { driver, connection } = await openConn(() => ({ delayMs: 200 }), { queryTimeoutMs: 20 });

    await expect(connection.query("SELECT 1 FROM DUMMY")).rejects.toThrow(/timed out/);

    expect(driver.connections[0]?.destroyCount).toBe(1);
    expect(connection.isClosed).toBe(true);
  });

  it("delegates commit, rollback and autocommit to the driver", async () => {
    const { driver, connection } = await openConn(() => ({}));
    await connection.setAutoCommit(false);
    await connection.commit();
    await connection.rollback();
    expect(driver.connections[0]?.autoCommit).toBe(false);
    expect(driver.connections[0]?.commitCount).toBe(1);
    expect(driver.connections[0]?.rollbackCount).toBe(1);
  });

  it("closes the underlying driver connection", async () => {
    const { connection } = await openConn(() => ({}));
    expect(connection.isClosed).toBe(false);
    await connection.close();
    expect(connection.isClosed).toBe(true);
  });
});

describe("Connection: statement options", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([0, -5, Number.NaN, 2 ** 31, Infinity])(
    "refuses the statement timeout %d before sending anything, instead of failing it at once",
    async (timeoutMs) => {
      const warning = vi.spyOn(process, "emitWarning");
      const { driver, connection } = await openConn(() => ({ rows: [{ ID: 1 }] }));

      await expect(connection.query("SELECT 1 FROM DUMMY", [], { timeoutMs })).rejects.toMatchObject({
        code: "CONFIG",
        message: `timeoutMs must be a whole number from 1 to 2147483647; received ${String(timeoutMs)}`,
      });

      expect(driver.connections[0]?.execCalls).toEqual([]);
      expect(warning).not.toHaveBeenCalled();
      expect(connection.isClosed).toBe(false);
    },
  );

  it("refuses a statement timeout given as text", async () => {
    const options: QueryOptions = {};
    Reflect.set(options, "timeoutMs", "2000");
    const { connection } = await openConn(() => ({}));

    await expect(connection.execute("INSERT INTO T VALUES (1)", [], options)).rejects.toMatchObject({
      code: "CONFIG",
      message: 'timeoutMs must be a whole number from 1 to 2147483647; received "2000"',
    });
  });

  it("refuses a per-call allowDestructive that is not a boolean", async () => {
    const options: QueryOptions = {};
    Reflect.set(options, "allowDestructive", "false");
    const { connection } = await openConn(() => ({}));

    await expect(connection.execute("DROP TABLE T", [], options)).rejects.toMatchObject({
      code: "CONFIG",
      message: 'allowDestructive must be true or false; received "false"',
    });
  });

  // JSON.parse yields values with no static type, the way untyped JavaScript passes them.
  it("refuses options that are not an object, such as a bare timeout", async () => {
    const { connection } = await openConn(() => ({}));

    await expect(connection.query("SELECT 1 FROM DUMMY", [], JSON.parse("5000"))).rejects.toMatchObject({
      code: "CONFIG",
      message: "Query options must be an object; received 5000",
    });
  });

  it("treats null options as no options", async () => {
    const { connection } = await openConn(() => ({ rows: [{ ID: 1 }] }));

    await expect(connection.query("SELECT 1 FROM DUMMY", [], JSON.parse("null"))).resolves.toMatchObject({
      rows: [{ ID: 1 }],
    });
  });

  it("runs a statement with the largest timeout a timer can hold", async () => {
    const { connection } = await openConn(() => ({ rows: [{ ID: 1 }] }));

    await expect(
      connection.query("SELECT 1 FROM DUMMY", [], { timeoutMs: 2_147_483_647 }),
    ).resolves.toMatchObject({ rows: [{ ID: 1 }] });
  });
});

describe("Connection: secrets", () => {
  it("keeps the database password, certificate and SAP login out of inspect and JSON output", async () => {
    const { connection } = await openConn(() => ({}), {
      password: "db-password-value",
      certificate: "certificate-body-value",
      user: "DB_TECHNICAL_USER",
      sapCredentials: { email: "sap-user@example.com", password: "sap-password-value" },
    });

    for (const dump of [
      inspect(connection),
      inspect(connection, { depth: null, showHidden: true }),
      JSON.stringify(connection),
    ]) {
      expect(dump).not.toMatch(/db-password-value|certificate-body-value|DB_TECHNICAL_USER|sap-user@|sap-password/);
    }
  });
});
