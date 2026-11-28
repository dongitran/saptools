// cspell:words unbackable
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as cf from "../../src/cf.js";
import type { CurrentCfTarget } from "../../src/cf.js";
import { HanaClient, buildConnectionConfig } from "../../src/client.js";
import { Connection } from "../../src/connection.js";
import type { ConnectionConfig } from "../../src/connection.js";
import type { ResolvedBindings, SelectedConnectionTarget } from "../../src/credentials.js";
import { DestructiveStatementError, QueryError, ReadOnlyViolationError } from "../../src/errors.js";
import { ConnectionPool } from "../../src/pool.js";
import { classifyStatement } from "../../src/statements.js";
import type { HanaClientInfo, PoolOptions, SqlParam } from "../../src/types.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import type { FakeResponder } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

/** Every credential value the client could hold: the binding's, and the SAP login's. */
const SECRET_VALUES = [
  "db-password",
  "test-certificate",
  "DB_USER",
  "HDI_USER",
  "HDI_PASSWORD",
  "sap-user@example.com",
  "sap-password-value",
] as const;

function expectNoSecrets(dump: string): void {
  for (const secret of SECRET_VALUES) {
    expect(dump).not.toContain(secret);
  }
}

async function packageVersion(): Promise<string> {
  const manifest: unknown = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const version: unknown = Reflect.get(Object(manifest), "version");
  return typeof version === "string" ? version : "";
}

const sampleTarget: CurrentCfTarget = {
  apiEndpoint: "https://api.cf.eu10.hana.ondemand.com",
  orgName: "example-org",
  spaceName: "space-demo",
  regionKey: "eu10",
};

const SAMPLE_INFO: HanaClientInfo = {
  selector: "eu10/example-org/space-demo/app-demo",
  appName: "app-demo",
  host: "hana.example.internal",
  schema: "APP_SCHEMA",
  role: "runtime",
  driver: "fake",
  credentialSource: "live",
};

let tempHome: string;

const clientResponder: FakeResponder = (sql) => {
  if (sql.includes("COUNT(*)")) {
    return { rows: [{ COUNT: 7 }], columns: [{ name: "COUNT", typeName: "BIGINT" }] };
  }
  if (sql.includes("SYS.TABLES")) {
    return {
      rows: [{ SCHEMA_NAME: "APP_SCHEMA", TABLE_NAME: "ORDERS", TABLE_TYPE: "COLUMN TABLE" }],
      columns: [],
    };
  }
  if (classifyStatement(sql) === "select") {
    return { rows: [{ ID: 1 }], columns: [{ name: "ID", typeName: "INTEGER" }] };
  }
  return { affectedRows: 2 };
};

function makeClient(
  responder: FakeResponder = clientResponder,
  overrides?: Partial<ConnectionConfig>,
  poolOptions?: PoolOptions,
) {
  const driver = new FakeHanaDriver(responder);
  const config = sampleConnectionConfig(overrides);
  const pool = new ConnectionPool(driver, config, poolOptions);
  const safety = { readOnly: config.readOnly, allowDestructive: config.allowDestructive };
  return { driver, client: new HanaClient(pool, SAMPLE_INFO, "", safety) };
}

/** A filter as an untyped caller can build it: `column` is present but undefined. */
function filterWithUndefined(column: string, rest: Record<string, SqlParam> = {}): Record<string, SqlParam> {
  const where: Record<string, SqlParam> = { ...rest };
  Reflect.set(where, column, undefined);
  return where;
}

async function readHistoryEntries(): Promise<readonly Record<string, unknown>[]> {
  const historyDir = join(tempHome, ".saptools", "cf-hana", "histories");
  try {
    const files = await readdir(historyDir);
    const entries: Record<string, unknown>[] = [];
    for (const file of files) {
      const raw = await readFile(join(historyDir, file), "utf8");
      entries.push(
        ...raw
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      );
    }
    return entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function readBackupCsvFiles(): Promise<readonly string[]> {
  const backupRoot = join(tempHome, ".saptools", "cf-hana", "backups");
  try {
    const months = await readdir(backupRoot);
    const files: string[] = [];
    for (const month of months) {
      const monthDir = join(backupRoot, month);
      const entries = await readdir(monthDir);
      for (const entry of entries) {
        if (entry.endsWith(".sql") && !entry.endsWith(".statement.sql")) {
          files.push(await readFile(join(monthDir, entry), "utf8"));
        }
      }
    }
    return files;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "cf-hana-client-"));
  vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
  vi.spyOn(cf, "cfEnvDirect").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:{"application_name":"app-demo","cf_api":"https://api.cf.eu10.hana.ondemand.com","organization_name":"example-org","space_name":"space-demo"}`);
  vi.stubEnv("HOME", tempHome);
  vi.stubEnv("USERPROFILE", tempHome);
  vi.stubEnv("SAP_EMAIL", "user@example.com");
  vi.stubEnv("SAP_PASSWORD", "secret");
});

afterEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  await rm(tempHome, { recursive: true, force: true });
});

const RESOLVED_AMBIENT: ResolvedBindings = {
  selector: "eu10/example-org/space-demo/app-demo",
  appName: "app-demo",
  bindings: [],
  source: "live",
  selectorSource: "ambient",
  regionConfirmed: true,
  selectorCanBePinned: true,
  apiEndpoint: "https://api.cf.eu10.hana.ondemand.com",
  orgName: "example-org",
  spaceName: "space-demo",
};

const RESOLVED_EXPLICIT: ResolvedBindings = { ...RESOLVED_AMBIENT, selectorSource: "explicit" };

const TARGET: SelectedConnectionTarget = {
  host: "hana.example.internal",
  port: 443,
  user: "DB_USER",
  password: "db-password",
  schema: "APP_SCHEMA",
  certificate: "test-certificate",
  databaseId: "DB-1",
};

describe("buildConnectionConfig", () => {
  it("threads resolved org/space/apiEndpoint/selectorSource into the connection config", () => {
    const config = buildConnectionConfig(RESOLVED_AMBIENT, TARGET, {});
    expect(config).toMatchObject({
      appName: "app-demo",
      orgName: "example-org",
      spaceName: "space-demo",
      apiEndpoint: "https://api.cf.eu10.hana.ondemand.com",
      selectorSource: "ambient",
    });
  });

  it("populates sapCredentials for an explicit selector when SAP env vars are set", () => {
    const config = buildConnectionConfig(RESOLVED_EXPLICIT, TARGET, {});
    expect(config.sapCredentials).toEqual({ email: "user@example.com", password: "secret" });
  });

  it("omits sapCredentials entirely when no SAP identity is available", () => {
    vi.stubEnv("SAP_EMAIL", "");
    vi.stubEnv("SAP_PASSWORD", "");
    const config = buildConnectionConfig(RESOLVED_AMBIENT, TARGET, {});
    expect(config).not.toHaveProperty("sapCredentials");
  });

  it("prefers explicit email/password options over environment variables", () => {
    vi.stubEnv("SAP_EMAIL", "env@example.com");
    vi.stubEnv("SAP_PASSWORD", "env-secret");
    const config = buildConnectionConfig(RESOLVED_EXPLICIT, TARGET, {
      email: "flag@example.com",
      password: "flag-secret",
    });
    expect(config.sapCredentials).toEqual({ email: "flag@example.com", password: "flag-secret" });
  });

  it("carries no SAP credentials for an ambient selector, whose tunnel reuses the current cf session", () => {
    expect(buildConnectionConfig(RESOLVED_AMBIENT, TARGET, {})).not.toHaveProperty("sapCredentials");
    expect(
      buildConnectionConfig(RESOLVED_AMBIENT, TARGET, { email: "flag@example.com", password: "flag-secret" }),
    ).not.toHaveProperty("sapCredentials");
  });

  it("omits sapCredentials for an explicit selector when no SAP identity is available", () => {
    vi.stubEnv("SAP_EMAIL", "");
    vi.stubEnv("SAP_PASSWORD", "");
    expect(buildConnectionConfig(RESOLVED_EXPLICIT, TARGET, {})).not.toHaveProperty("sapCredentials");
  });
});

describe("HanaClient: secrets stay out of logs", () => {
  beforeEach(() => {
    vi.stubEnv("SAP_EMAIL", "sap-user@example.com");
    vi.stubEnv("SAP_PASSWORD", "sap-password-value");
    vi.stubEnv("CF_HANA_DRIVER", "fake");
  });

  it("keeps credentials out of inspect and JSON output of a connected client", async () => {
    const client = await HanaClient.connect("app-demo");
    try {
      await client.query("SELECT 1 FROM DUMMY");

      expectNoSecrets(inspect(client));
      expectNoSecrets(inspect(client, { depth: null, showHidden: true }));
      expectNoSecrets(JSON.stringify(client));
      expect(inspect(client)).toContain("eu10/example-org/space-demo/app-demo");
      expect(client.databaseUser).toBe("DB_USER");
    } finally {
      await client.close();
    }
  });

  it("keeps an explicit selector's SAP login out of inspect and JSON output", async () => {
    const { client } = makeClient(clientResponder, {
      password: "db-password",
      certificate: "test-certificate",
      user: "DB_USER",
      sapCredentials: { email: "sap-user@example.com", password: "sap-password-value" },
    });
    await client.query("SELECT 1 FROM DUMMY");

    expectNoSecrets(inspect(client, { depth: null, showHidden: true }));
    expectNoSecrets(JSON.stringify(client));
  });

  it("keeps credentials out of inspect and JSON output of a transaction", async () => {
    const client = await HanaClient.connect("app-demo");
    try {
      const dumps = await client.transaction(async (tx) => {
        await tx.query("SELECT 1 FROM DUMMY");
        return [inspect(tx), inspect(tx, { depth: null, showHidden: true }), JSON.stringify(tx)];
      });
      for (const dump of dumps) {
        expectNoSecrets(dump);
      }
    } finally {
      await client.close();
    }
  });
});

describe("HanaClient: waiting for a pooled connection", () => {
  it("fails client.query() inside client.transaction() on a single connection instead of waiting for itself", async () => {
    vi.stubEnv("CF_HANA_DRIVER", "fake");
    const client = await HanaClient.connect("app-demo", { pool: false, queryTimeoutMs: 40 });
    try {
      const started = Date.now();
      await expect(
        client.transaction(async () => await client.query("SELECT 1 FROM DUMMY")),
      ).rejects.toMatchObject({
        code: "TIMEOUT",
        message: expect.stringContaining("Timed out after 40ms waiting for a free pooled connection (pool.max 1"),
      });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await client.close();
    }
  });

  it("rolls the transaction back after that wait fails", async () => {
    const { driver, client } = makeClient(clientResponder, undefined, { max: 1 });

    await expect(
      client.transaction(async (tx) => {
        await tx.execute("INSERT INTO ORDERS VALUES (1)");
        await client.query("SELECT * FROM ORDERS", [], { timeoutMs: 30 });
      }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });

    expect(driver.connections[0]?.rollbackCount).toBe(1);
    expect(driver.connections[0]?.commitCount).toBe(0);
  });

  it("bounds the wait for a busy pool by the call's own timeoutMs", async () => {
    const { client } = makeClient(
      (sql) => (sql.includes("SLOW") ? { rows: [], delayMs: 400 } : { rows: [{ ID: 1 }] }),
      undefined,
      { max: 1 },
    );
    const slow = client.query("SELECT * FROM SLOW_TABLE");
    const started = Date.now();

    await expect(client.query("SELECT * FROM ORDERS", [], { timeoutMs: 30 })).rejects.toThrow(
      /^Timed out after 30ms waiting for a free pooled connection/,
    );
    expect(Date.now() - started).toBeLessThan(300);
    await expect(slow).resolves.toMatchObject({ statement: "select" });
  });

  it("refuses an invalid per-call timeout before borrowing a connection", async () => {
    const { driver, client } = makeClient();

    await expect(client.query("SELECT 1 FROM DUMMY", [], { timeoutMs: Infinity })).rejects.toMatchObject({
      code: "CONFIG",
      message: "timeoutMs must be a whole number from 1 to 2147483647; received Infinity",
    });
    expect(driver.connectCount).toBe(0);
  });
});

describe("HanaClient: SQL history", () => {
  it("records selectFrom, insertInto, update and deleteFrom without parameter values", async () => {
    const { client } = makeClient();

    await client.selectFrom({ schema: "APP_SCHEMA", table: "ORDERS", where: { TOKEN: "hidden-select-value" } });
    await client.insertInto("APP_SCHEMA", "ORDERS", { ID: 1, TOKEN: "hidden-insert-value" });
    await client.update("APP_SCHEMA", "ORDERS", { TOKEN: "hidden-update-value" }, { ID: 1 });
    await client.deleteFrom("APP_SCHEMA", "ORDERS", { TOKEN: "hidden-delete-value" });

    const entries = await readHistoryEntries();
    expect(entries.map((entry) => [entry["operation"], entry["statement"], entry["paramCount"]])).toEqual([
      ["query", "select", 1],
      ["execute", "dml", 2],
      ["execute", "dml", 2],
      ["execute", "dml", 1],
    ]);
    const statements = entries.map((entry) => String(entry["sql"]));
    expect(statements.map((sql) => sql.split(" ")[0])).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
    expect(statements.every((sql) => sql.includes('"APP_SCHEMA"."ORDERS"'))).toBe(true);
    expect(JSON.stringify(entries)).not.toContain("hidden-");
  });

  it("records statements inside transaction() without parameter values", async () => {
    const { client } = makeClient();

    await client.transaction(async (tx) => {
      await tx.query("SELECT * FROM ORDERS WHERE TOKEN = ?", ["hidden-tx-select"]);
      await tx.execute("UPDATE ORDERS SET STATUS = ? WHERE ID = ?", ["hidden-tx-update", 1]);
    });

    const entries = await readHistoryEntries();
    expect(entries).toEqual([
      expect.objectContaining({
        operation: "query",
        statement: "select",
        sql: "SELECT * FROM ORDERS WHERE TOKEN = ?",
        paramCount: 1,
        rowCount: 1,
      }),
      expect.objectContaining({
        operation: "execute",
        statement: "dml",
        sql: "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
        paramCount: 2,
        rowCount: 2,
      }),
    ]);
    expect(JSON.stringify(entries)).not.toContain("hidden-tx");
  });

  it("keeps the entry of a statement that ran in a transaction that later rolled back", async () => {
    const { client } = makeClient();

    await expect(
      client.transaction(async (tx) => {
        await tx.execute("UPDATE ORDERS SET STATUS = 'X' WHERE ID = 1");
        throw new Error("abandon the transaction");
      }),
    ).rejects.toThrow("abandon the transaction");

    await expect(readHistoryEntries()).resolves.toEqual([
      expect.objectContaining({ operation: "execute", sql: "UPDATE ORDERS SET STATUS = 'X' WHERE ID = 1" }),
    ]);
  });

  it("keeps count() helper SQL out of history", async () => {
    const { client } = makeClient();
    await client.count({ schema: "APP_SCHEMA", table: "ORDERS" });
    await expect(readHistoryEntries()).resolves.toEqual([]);
  });

  it("records the package version from package.json", async () => {
    const { client } = makeClient();
    await client.query("SELECT * FROM ORDERS");

    const entries = await readHistoryEntries();
    expect(entries[0]?.["version"]).toBe(await packageVersion());
  });
});

describe("HanaClient", () => {
  it("exposes ambient selector provenance in additive connection metadata", async () => {
    vi.stubEnv("CF_HANA_DRIVER", "fake");
    const client = await HanaClient.connect("app-demo");

    expect(client.info).toMatchObject({
      selector: "eu10/example-org/space-demo/app-demo",
      selectorSource: "ambient",
      regionConfirmed: true,
      selectorCanBePinned: true,
      bindingName: "hana-primary",
      bindingIndex: 0,
      availableBindingNames: ["hana-primary"],
    });
    expect(client.databaseUser).toBe("DB_USER");
    await client.close();
  });

  it("keeps programmatic connection resolution silent", async () => {
    vi.stubEnv("CF_HANA_DRIVER", "fake");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const client = await HanaClient.connect("app-demo");
      await client.close();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  it("runs a query", async () => {
    const { client } = makeClient();
    await expect(client.query("SELECT * FROM ORDERS")).resolves.toMatchObject({
      rows: [{ ID: 1 }],
    });
  });

  it("records direct query history without parameter values", async () => {
    const { client } = makeClient();
    await client.query("SELECT * FROM ORDERS WHERE TOKEN = ?", [
      "hidden-parameter-value",
    ]);

    const entries = await readHistoryEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      selector: "eu10/example-org/space-demo/app-demo",
      appName: "app-demo",
      schema: "APP_SCHEMA",
      operation: "query",
      statement: "select",
      sql: "SELECT * FROM ORDERS WHERE TOKEN = ?",
      paramCount: 1,
      rowCount: 1,
    });
    expect(JSON.stringify(entries)).not.toContain("hidden-parameter-value");
  });

  it("runs an execute statement", async () => {
    const { client } = makeClient();
    await expect(client.execute("INSERT INTO ORDERS VALUES (1)")).resolves.toMatchObject({
      rowCount: 2,
    });
  });

  it("records direct execute history", async () => {
    const { client } = makeClient();
    await client.execute("UPDATE ORDERS SET STATUS = ? WHERE ID = ?", ["DONE", 1]);

    await expect(readHistoryEntries()).resolves.toEqual([
      expect.objectContaining({
        operation: "execute",
        statement: "dml",
        sql: "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
        paramCount: 2,
        rowCount: 2,
      }),
    ]);
  });

  it("backs up rows for a write statement before callers execute it", async () => {
    const { driver, client } = makeClient((sql, params) => {
      if (sql === "SELECT * FROM ORDERS WHERE ID = ?") {
        return {
          rows: [{ ID: params[0] as number, STATUS: "OPEN" }],
          columns: [
            { name: "ID", typeName: "INTEGER" },
            { name: "STATUS", typeName: "NVARCHAR" },
          ],
        };
      }
      return { affectedRows: 1 };
    });

    const backup = await client.backupWriteStatement(
      "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
      ["DONE", 7],
    );
    await client.query("UPDATE ORDERS SET STATUS = ? WHERE ID = ?", ["DONE", 7]);

    expect(backup?.rowCount).toBe(1);
    expect(driver.connections[0]?.execCalls.map((call) => call.sql)).toEqual([
      "SELECT * FROM ORDERS WHERE ID = ?",
      "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
    ]);
    await expect(readBackupCsvFiles()).resolves.toEqual(["ID,STATUS\r\n7,OPEN"]);
  });

  it("records the schema, binding, host and both statements with their values in the backup metadata", async () => {
    const { client } = makeClient((sql, params) =>
      sql === "SELECT * FROM ORDERS WHERE ID = ?"
        ? { rows: [{ ID: params[0] as number }], columns: [{ name: "ID", typeName: "INTEGER" }] }
        : { affectedRows: 1 },
    );

    const backup = await client.backupWriteStatement("UPDATE ORDERS SET STATUS = ? WHERE ID = ?", ["DONE", 7]);
    const metadata: unknown = JSON.parse(await readFile(backup?.metadataPath ?? "", "utf8"));

    expect(metadata).toMatchObject({
      schema: client.info.schema,
      host: client.info.host,
      bindingName: client.info.bindingName ?? null,
      statementSql: "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
      selectSql: "SELECT * FROM ORDERS WHERE ID = ?",
    });
    expect(JSON.stringify(metadata)).toContain('"DONE"');
  });

  it("backs up rows for an UPSERT statement before callers execute it", async () => {
    const { driver, client } = makeClient((sql, params) => {
      if (sql === "SELECT * FROM ORDERS WHERE ID = ?") {
        return {
          rows: [{ ID: params[0] as number, STATUS: "OPEN" }],
          columns: [
            { name: "ID", typeName: "INTEGER" },
            { name: "STATUS", typeName: "NVARCHAR" },
          ],
        };
      }
      return { affectedRows: 1 };
    });

    const sql = "UPSERT ORDERS VALUES (?, ?) WHERE ID = ?";
    const backup = await client.backupWriteStatement(sql, [7, "DONE", 7]);
    await client.query(sql, [7, "DONE", 7]);

    expect(backup?.rowCount).toBe(1);
    expect(driver.connections[0]?.execCalls.map((call) => call.sql)).toEqual([
      "SELECT * FROM ORDERS WHERE ID = ?",
      sql,
    ]);
    await expect(readBackupCsvFiles()).resolves.toEqual(["ID,STATUS\r\n7,OPEN"]);
  });

  it("backs up rows for REPLACE before callers execute it", async () => {
    const { driver, client } = makeClient();
    const sql = "REPLACE ORDERS VALUES (?, ?) WHERE ID = ?";

    const backup = await client.backupWriteStatement(sql, [7, "DONE", 7]);
    await client.query(sql, [7, "DONE", 7]);

    expect(backup?.rowCount).toBe(1);
    expect(driver.connections[0]?.execCalls.map((call) => call.sql)).toEqual([
      "SELECT * FROM ORDERS WHERE ID = ?",
      sql,
    ]);
  });

  it("backs up matched MERGE rows before callers execute it", async () => {
    const { driver, client } = makeClient();
    const sql =
      "MERGE INTO ORDERS target USING SOURCE_ROWS source ON target.ID = source.ID " +
      "WHEN MATCHED THEN UPDATE SET target.STATUS = source.STATUS";

    const backup = await client.backupWriteStatement(sql);
    await client.query(sql);

    expect(backup?.rowCount).toBe(1);
    expect(driver.connections[0]?.execCalls.map((call) => call.sql)).toEqual([
      "SELECT target.* FROM ORDERS target " +
        "WHERE EXISTS (SELECT 1 FROM SOURCE_ROWS source WHERE (target.ID = source.ID))",
      sql,
    ]);
  });

  it("refuses an unbackable MERGE before opening a database connection", async () => {
    const { driver, client } = makeClient();
    await expect(
      client.backupWriteStatement(
        "MERGE INTO (SELECT * FROM ORDERS) target USING SOURCE_ROWS source " +
          "ON target.ID = source.ID WHEN MATCHED THEN DELETE",
      ),
    ).rejects.toThrow(/trustworthy backup target/i);
    expect(driver.connections).toHaveLength(0);
  });

  it("does not create a backup for non-write statements", async () => {
    const { client } = makeClient();
    await expect(client.backupWriteStatement("SELECT * FROM ORDERS")).resolves.toBeUndefined();
    await expect(readBackupCsvFiles()).resolves.toEqual([]);
  });

  it("does not run the write when the backup SELECT fails", async () => {
    const failure = new Error("backup read failed");
    const { driver, client } = makeClient((sql) => {
      if (sql === "SELECT * FROM ORDERS WHERE ID = ?") {
        return { error: failure };
      }
      return { affectedRows: 1 };
    });

    await expect(
      client.backupWriteStatement("DELETE FROM ORDERS WHERE ID = ?", [7]),
    ).rejects.toThrow("backup read failed");

    expect(driver.connections[0]?.execCalls.map((call) => call.sql)).toEqual([
      "SELECT * FROM ORDERS WHERE ID = ?",
    ]);
    await expect(readBackupCsvFiles()).resolves.toEqual([]);
  });

  it("builds a SELECT via selectFrom", async () => {
    const { driver, client } = makeClient();
    await client.selectFrom({ schema: "APP_SCHEMA", table: "ORDERS", where: { ID: 1 } });
    expect(driver.connections[0]?.execCalls[0]?.sql).toContain('"APP_SCHEMA"."ORDERS"');
  });

  it("counts rows", async () => {
    const { client } = makeClient();
    await expect(client.count({ schema: "APP_SCHEMA", table: "ORDERS" })).resolves.toBe(7);
  });

  it("inserts, updates and deletes rows", async () => {
    const { driver, client } = makeClient();
    await client.insertInto("APP_SCHEMA", "ORDERS", { ID: 1, STATUS: "OPEN" });
    await client.update("APP_SCHEMA", "ORDERS", { STATUS: "SHIPPED" }, { ID: 1 });
    await client.deleteFrom("APP_SCHEMA", "ORDERS", { ID: 1 });
    const statements = driver.connections[0]?.execCalls.map((call) => call.sql) ?? [];
    expect(statements[0]).toContain("INSERT INTO");
    expect(statements[1]).toContain("UPDATE");
    expect(statements[2]).toContain("DELETE FROM");
  });

  it("lists tables", async () => {
    const { client } = makeClient();
    await expect(client.listTables("APP_SCHEMA")).resolves.toEqual([
      { schema: "APP_SCHEMA", name: "ORDERS", type: "COLUMN TABLE", rowCount: undefined },
    ]);
  });

  it("does not record catalog helper SQL as user history", async () => {
    const { client } = makeClient();
    await client.listTables("APP_SCHEMA");
    await expect(readHistoryEntries()).resolves.toEqual([]);
  });

  it("pings on one pooled connection with a bare DUMMY read and records no user history", async () => {
    const { driver, client } = makeClient();

    const first = await client.ping();
    const second = await client.ping();

    expect(Number.isInteger(first) && first >= 0).toBe(true);
    expect(Number.isInteger(second) && second >= 0).toBe(true);
    expect(driver.connectCount).toBe(1);
    expect(driver.connections[0]?.execCalls.map((call) => call.sql)).toEqual([
      "SELECT 1 FROM DUMMY",
      "SELECT 1 FROM DUMMY",
    ]);
    await expect(readHistoryEntries()).resolves.toEqual([]);
  });

  it("uses distinct statement names for concurrent explain calls", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(123);
    const { driver, client } = makeClient();
    await Promise.all([
      client.explain("SELECT * FROM ORDERS"),
      client.explain("SELECT * FROM ORDERS"),
    ]);

    const explainStatements = driver.connections
      .flatMap((connection) => connection.execCalls)
      .map((call) => call.sql)
      .filter((sql) => sql.startsWith("EXPLAIN PLAN"));
    const names = explainStatements.map((sql) => {
      const match = /STATEMENT_NAME = '([^']+)'/.exec(sql);
      return match?.[1] ?? "";
    });

    expect(new Set(names).size).toBe(2);
    now.mockRestore();
  });

  it("explains a SELECT on a read-only client and still cleans up", async () => {
    const { driver, client } = makeClient(clientResponder, { readOnly: true });
    await expect(client.explain("SELECT * FROM ORDERS")).resolves.toMatchObject({
      statement: "select",
    });

    const statements = driver.connections[0]?.execCalls.map((call) => call.sql) ?? [];
    expect(statements.some((sql) => sql.startsWith("EXPLAIN PLAN"))).toBe(true);
    expect(
      statements.some((sql) => sql.startsWith("DELETE FROM EXPLAIN_PLAN_TABLE")),
    ).toBe(true);
  });

  it("does not explain DML on a read-only client, and opens no connection for it", async () => {
    const { driver, client } = makeClient(clientResponder, { readOnly: true });
    await expect(client.explain("DELETE FROM ORDERS WHERE ID = ?", [1])).rejects.toThrow(
      /read-only/,
    );
    expect(driver.connectCount).toBe(0);
  });

  it("commits a transaction on success", async () => {
    const { driver, client } = makeClient();
    const result = await client.transaction(async (tx) => {
      await tx.execute("INSERT INTO ORDERS VALUES (1)");
      return "done";
    });
    expect(result).toBe("done");
    expect(driver.connections[0]?.commitCount).toBe(1);
  });

  it("rolls back a transaction when the work throws", async () => {
    const { driver, client } = makeClient();
    await expect(
      client.transaction(() => Promise.reject(new Error("work failed"))),
    ).rejects.toThrow("work failed");
    expect(driver.connections[0]?.rollbackCount).toBe(1);
  });

  it("connect() resolves credentials and builds a client", async () => {
    vi.stubEnv("CF_HANA_DRIVER", "fake");
    const client = await HanaClient.connect("app-demo");
    expect(client.info.driver).toBe("fake");
    expect(client.info.schema).toBe("APP_SCHEMA");
    expect(client.info.role).toBe("runtime");
    expect(client.info.credentialSource).toBe("live");
    await client.close();
  });
});

describe("HanaClient: refusals that need no database connection", () => {
  it.each([
    [
      "selectFrom",
      (client: HanaClient) =>
        client.selectFrom({ schema: "APP_SCHEMA", table: "ORDERS", where: filterWithUndefined("STATUS") }),
    ],
    [
      "count",
      (client: HanaClient) =>
        client.count({ schema: "APP_SCHEMA", table: "ORDERS", where: filterWithUndefined("STATUS") }),
    ],
    [
      "update",
      (client: HanaClient) =>
        client.update("APP_SCHEMA", "ORDERS", { NOTE: "x" }, filterWithUndefined("STATUS", { ID: 1 })),
    ],
    [
      "deleteFrom",
      (client: HanaClient) => client.deleteFrom("APP_SCHEMA", "ORDERS", filterWithUndefined("STATUS", { ID: 1 })),
    ],
  ])("%s refuses an undefined filter value instead of matching nothing", async (_name, run) => {
    const { driver, client } = makeClient();

    await expect(run(client)).rejects.toThrow(QueryError);
    await expect(run(client)).rejects.toThrow(
      'WHERE filter value for "STATUS" is undefined; use null to match NULL, or leave the column out',
    );
    expect(driver.connectCount).toBe(0);
  });

  it("refuses a write on a read-only client before borrowing a connection", async () => {
    const { driver, client } = makeClient(clientResponder, { readOnly: true });

    await expect(client.query("DELETE FROM ORDERS WHERE ID = ?", [1])).rejects.toBeInstanceOf(
      ReadOnlyViolationError,
    );
    await expect(client.execute("UPDATE ORDERS SET STATUS = 'X' WHERE ID = 1")).rejects.toBeInstanceOf(
      ReadOnlyViolationError,
    );
    await expect(
      client.backupWriteStatement("UPDATE ORDERS SET STATUS = ? WHERE ID = ?", ["X", 1]),
    ).rejects.toBeInstanceOf(ReadOnlyViolationError);
    expect(driver.connectCount).toBe(0);
  });

  it("refuses a destructive statement before borrowing a connection unless it is allowed", async () => {
    const { driver, client } = makeClient();

    await expect(client.execute("DROP TABLE ORDERS")).rejects.toBeInstanceOf(DestructiveStatementError);
    await expect(client.query("DELETE FROM ORDERS")).rejects.toBeInstanceOf(DestructiveStatementError);
    expect(driver.connectCount).toBe(0);
    await expect(client.execute("DROP TABLE ORDERS", [], { allowDestructive: true })).resolves.toMatchObject({
      statement: "ddl",
    });
  });

  it("runs a destructive statement on a client that allows them", async () => {
    const { client } = makeClient(clientResponder, { allowDestructive: true });

    await expect(client.execute("DROP TABLE ORDERS")).resolves.toMatchObject({ statement: "ddl" });
  });

  it("refuses a parameter-count mismatch before borrowing a connection", async () => {
    const { driver, client } = makeClient();

    await expect(client.query("SELECT * FROM ORDERS WHERE ID = ?")).rejects.toThrow(
      "SQL expects 1 bound parameter(s) but received 0 value(s)",
    );
    expect(driver.connectCount).toBe(0);
  });

  it("reports a read-only refusal ahead of the parameter count", async () => {
    const { client } = makeClient(clientResponder, { readOnly: true });

    await expect(client.query("DELETE FROM ORDERS WHERE ID = ?")).rejects.toBeInstanceOf(ReadOnlyViolationError);
  });

  it("connect() gives the client its safety settings, so a refused write opens no connection", async () => {
    vi.stubEnv("CF_HANA_DRIVER", "fake");
    const open = vi.spyOn(Connection, "open");
    const client = await HanaClient.connect("app-demo", { readOnly: true });
    try {
      await expect(client.query("DELETE FROM ORDERS WHERE ID = 1")).rejects.toBeInstanceOf(ReadOnlyViolationError);
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      await client.close();
    }
  });
});
