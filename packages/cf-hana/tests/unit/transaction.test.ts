import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { Connection } from "../../src/connection.js";
import { Transaction } from "../../src/transaction.js";
import type { StatementRecorder } from "../../src/transaction.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import type { FakeResponder } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

async function openTxConnection(responder: FakeResponder = () => ({ affectedRows: 1 })) {
  const driver = new FakeHanaDriver(responder);
  const connection = await Connection.open(
    driver,
    sampleConnectionConfig({
      password: "db-password-value",
      certificate: "certificate-body-value",
      sapCredentials: { email: "sap-user@example.com", password: "sap-password-value" },
    }),
  );
  return { driver, connection };
}

interface RecordedCall {
  readonly operation: string;
  readonly sql: string;
  readonly paramCount: number;
  readonly statement: string;
  readonly rowCount: number;
}

function recordInto(calls: RecordedCall[]): StatementRecorder {
  return (operation, sql, params, result) => {
    calls.push({ operation, sql, paramCount: params.length, statement: result.statement, rowCount: result.rowCount });
    return Promise.resolve();
  };
}

describe("Transaction", () => {
  it("executes statements and commits", async () => {
    const { driver, connection } = await openTxConnection();
    const tx = new Transaction(connection);
    await tx.execute("INSERT INTO T VALUES (1)");
    await tx.commit();
    expect(driver.connections[0]?.commitCount).toBe(1);
    expect(tx.isFinished).toBe(true);
  });

  it("rolls back", async () => {
    const { driver, connection } = await openTxConnection();
    const tx = new Transaction(connection);
    await tx.rollback();
    expect(driver.connections[0]?.rollbackCount).toBe(1);
    expect(tx.isFinished).toBe(true);
  });

  it("runs queries within the transaction", async () => {
    const { connection } = await openTxConnection();
    const tx = new Transaction(connection);
    await expect(tx.query("SELECT * FROM T")).resolves.toMatchObject({ statement: "select" });
  });

  it("rejects any use after commit", async () => {
    const { connection } = await openTxConnection();
    const tx = new Transaction(connection);
    await tx.commit();
    await expect(tx.commit()).rejects.toThrow(/already been committed/);
    await expect(tx.query("SELECT 1 FROM DUMMY")).rejects.toThrow(/already been committed/);
  });

  it("refuses an invalid statement timeout before sending the statement", async () => {
    const { driver, connection } = await openTxConnection();
    const tx = new Transaction(connection);

    await expect(tx.execute("INSERT INTO T VALUES (1)", [], { timeoutMs: 0 })).rejects.toMatchObject({
      code: "CONFIG",
      message: "timeoutMs must be a whole number from 1 to 2147483647; received 0",
    });
    expect(driver.connections[0]?.execCalls).toEqual([]);
  });
});

describe("Transaction: recording statements", () => {
  it("reports each statement that ran to its recorder", async () => {
    const calls: RecordedCall[] = [];
    const { connection } = await openTxConnection((sql) =>
      sql.startsWith("SELECT") ? { rows: [{ ID: 1 }], columns: [{ name: "ID", typeName: "INTEGER" }] } : { affectedRows: 3 },
    );
    const tx = new Transaction(connection, recordInto(calls));

    await tx.query("SELECT ID FROM T WHERE NAME = ?", ["hidden-parameter-value"]);
    await tx.execute("UPDATE T SET NAME = ? WHERE ID = ?", ["x", 1]);
    await tx.commit();

    expect(calls).toEqual([
      { operation: "query", sql: "SELECT ID FROM T WHERE NAME = ?", paramCount: 1, statement: "select", rowCount: 1 },
      { operation: "execute", sql: "UPDATE T SET NAME = ? WHERE ID = ?", paramCount: 2, statement: "dml", rowCount: 3 },
    ]);
  });

  it("reports nothing for a statement that failed", async () => {
    const calls: RecordedCall[] = [];
    const { connection } = await openTxConnection(() => ({ error: new Error("statement failed") }));
    const tx = new Transaction(connection, recordInto(calls));

    await expect(tx.execute("INSERT INTO T VALUES (1)")).rejects.toThrow("statement failed");

    expect(calls).toEqual([]);
  });
});

describe("Transaction: secrets", () => {
  it("keeps the database password, certificate and SAP login out of inspect and JSON output", async () => {
    const { connection } = await openTxConnection();
    const tx = new Transaction(connection);

    for (const dump of [inspect(tx), inspect(tx, { depth: null, showHidden: true }), JSON.stringify(tx)]) {
      expect(dump).not.toMatch(/db-password-value|certificate-body-value|sap-user@|sap-password/);
    }
  });
});
