import { describe, expect, it } from "vitest";

import { describeTable, listCatalogObjects, listColumns, listSchemas, listTables } from "../../src/catalog.js";
import { Connection } from "../../src/connection.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import type { FakeResponder } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

const catalogResponder: FakeResponder = (sql) => {
  if (sql.includes("SYS.SCHEMAS")) {
    return {
      rows: [{ SCHEMA_NAME: "APP" }, { SCHEMA_NAME: "SYS" }],
      columns: [{ name: "SCHEMA_NAME", typeName: "NVARCHAR" }],
    };
  }
  if (sql.includes("SYS.TABLES") && sql.includes("SYS.VIEWS")) {
    return {
      rows: [
        { SCHEMA_NAME: "APP", OBJECT_NAME: "ORDERS", OBJECT_TYPE: "TABLE" },
        { SCHEMA_NAME: "APP", OBJECT_NAME: "ORDER_VIEW", OBJECT_TYPE: "VIEW" },
      ],
      columns: [],
    };
  }
  if (sql.includes("SYS.TABLES")) {
    return {
      rows: [{ SCHEMA_NAME: "APP", TABLE_NAME: "ORDERS", TABLE_TYPE: "COLUMN TABLE" }],
      columns: [],
    };
  }
  if (sql.includes("SYS.TABLE_COLUMNS")) {
    return {
      rows: [
        {
          COLUMN_NAME: "ID",
          DATA_TYPE_NAME: "INTEGER",
          LENGTH: 10,
          SCALE: null,
          IS_NULLABLE: "FALSE",
          POSITION: 1,
        },
        {
          COLUMN_NAME: "NOTE",
          DATA_TYPE_NAME: "NVARCHAR",
          LENGTH: 255,
          SCALE: null,
          IS_NULLABLE: "TRUE",
          POSITION: 2,
        },
      ],
      columns: [],
    };
  }
  return {};
};

async function openCatalogConnection(): Promise<{
  readonly connection: Connection;
  readonly driver: FakeHanaDriver;
}> {
  const driver = new FakeHanaDriver(catalogResponder);
  const connection = await Connection.open(driver, sampleConnectionConfig());
  return { connection, driver };
}

describe("catalog", () => {
  it("lists schemas", async () => {
    const { connection } = await openCatalogConnection();
    await expect(listSchemas(connection)).resolves.toEqual(["APP", "SYS"]);
  });

  it("lists tables in a schema", async () => {
    const { connection } = await openCatalogConnection();
    await expect(listTables(connection, "APP")).resolves.toEqual([
      { schema: "APP", name: "ORDERS", type: "COLUMN TABLE", rowCount: undefined },
    ]);
  });

  it("lists table and view catalog objects for suggestions", async () => {
    const { connection } = await openCatalogConnection();
    await expect(listCatalogObjects(connection, "APP")).resolves.toEqual([
      { schema: "APP", name: "ORDERS", type: "TABLE" },
      { schema: "APP", name: "ORDER_VIEW", type: "VIEW" },
    ]);
  });

  it("lists columns of a table", async () => {
    const { connection } = await openCatalogConnection();
    await expect(listColumns(connection, "APP", "ORDERS")).resolves.toEqual([
      {
        name: "ID",
        dataType: "INTEGER",
        length: 10,
        scale: undefined,
        nullable: false,
        position: 1,
      },
      {
        name: "NOTE",
        dataType: "NVARCHAR",
        length: 255,
        scale: undefined,
        nullable: true,
        position: 2,
      },
    ]);
  });

  it("lists the columns of a view, which SYS.TABLE_COLUMNS does not describe", async () => {
    const driver = new FakeHanaDriver((sql, params) => {
      // Mirrors HANA: only SYS.VIEW_COLUMNS knows a view's columns.
      const viewLookup = sql.includes("SYS.VIEW_COLUMNS") && params.includes("ORDER_VIEW");
      return {
        rows: viewLookup
          ? [
              {
                COLUMN_NAME: "ID",
                DATA_TYPE_NAME: "INTEGER",
                LENGTH: 10,
                SCALE: 0,
                IS_NULLABLE: "FALSE",
                POSITION: 1,
              },
              {
                COLUMN_NAME: "IS_OPEN",
                DATA_TYPE_NAME: "BOOLEAN",
                LENGTH: 2,
                SCALE: null,
                IS_NULLABLE: "TRUE",
                POSITION: 2,
              },
            ]
          : [],
        columns: [],
      };
    });
    const connection = await Connection.open(driver, sampleConnectionConfig());

    await expect(listColumns(connection, "APP", "ORDER_VIEW")).resolves.toEqual([
      { name: "ID", dataType: "INTEGER", length: 10, scale: 0, nullable: false, position: 1 },
      {
        name: "IS_OPEN",
        dataType: "BOOLEAN",
        length: 2,
        scale: undefined,
        nullable: true,
        position: 2,
      },
    ]);
    const call = driver.connections[0]?.execCalls[0];
    expect(call?.sql).toContain("SYS.TABLE_COLUMNS");
    expect(call?.params).toEqual(["APP", "ORDER_VIEW", "APP", "ORDER_VIEW"]);
  });

  it("describes a table together with its columns", async () => {
    const { connection } = await openCatalogConnection();
    const description = await describeTable(connection, "APP", "ORDERS");
    expect(description.table?.name).toBe("ORDERS");
    expect(description.columns).toHaveLength(2);
  });

  it("does not auto-limit catalog metadata queries", async () => {
    const { connection, driver } = await openCatalogConnection();

    await listSchemas(connection);
    await listTables(connection, "APP");
    await listColumns(connection, "APP", "ORDERS");
    await listCatalogObjects(connection, "APP");

    const sql = driver.connections[0]?.execCalls.map((call) => call.sql) ?? [];
    expect(sql.every((statement) => !statement.includes(" LIMIT "))).toBe(true);
  });
});
