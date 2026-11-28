// cspell:words SYNON
import { describe, expect, it } from "vitest";

import {
  describeColumns,
  describeTable,
  listCatalogObjects,
  listColumns,
  listSchemas,
  listTables,
} from "../../src/catalog.js";
import { Connection } from "../../src/connection.js";
import { QueryError } from "../../src/errors.js";
import type { SqlParam } from "../../src/types.js";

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

  it("lists the schema's synonyms among the objects for suggestions, keeping only known types", async () => {
    const driver = new FakeHanaDriver((sql) =>
      sql.includes("SYS.SYNONYMS")
        ? {
            rows: [
              { SCHEMA_NAME: "APP", OBJECT_NAME: "ORDERS", OBJECT_TYPE: "TABLE" },
              { SCHEMA_NAME: "APP", OBJECT_NAME: "TEMPLATE_USER", OBJECT_TYPE: "SYNONYM" },
              { SCHEMA_NAME: "APP", OBJECT_NAME: "ODD", OBJECT_TYPE: "SYNON" },
            ],
          }
        : {},
    );
    const connection = await Connection.open(driver, sampleConnectionConfig());

    await expect(listCatalogObjects(connection, "APP")).resolves.toEqual([
      { schema: "APP", name: "ORDERS", type: "TABLE" },
      { schema: "APP", name: "TEMPLATE_USER", type: "SYNONYM" },
    ]);
    const call = driver.connections[0]?.execCalls[0];
    expect(call?.sql).toContain("SYS.TABLES");
    expect(call?.sql).toContain("SYS.VIEWS");
    expect(call?.params).toEqual(["APP", "APP", "APP"]);
  });
});

const TEMPLATE_USER_COLUMNS = [
  { COLUMN_NAME: "ID", DATA_TYPE_NAME: "NVARCHAR", LENGTH: 36, SCALE: null, IS_NULLABLE: "FALSE", POSITION: 1 },
  { COLUMN_NAME: "EMAIL", DATA_TYPE_NAME: "NVARCHAR", LENGTH: 255, SCALE: null, IS_NULLABLE: "TRUE", POSITION: 2 },
];
const TEMPLATE_USER_COLUMN_INFO = [
  { name: "ID", dataType: "NVARCHAR", length: 36, scale: undefined, nullable: false, position: 1 },
  { name: "EMAIL", dataType: "NVARCHAR", length: 255, scale: undefined, nullable: true, position: 2 },
];

type CatalogRow = Record<string, SqlParam>;

/**
 * Mirrors HANA: a synonym has no rows in SYS.TABLE_COLUMNS or SYS.VIEW_COLUMNS,
 * only a row in SYS.SYNONYMS naming the object it stands for.
 */
function synonymCatalog(
  synonyms: Readonly<Record<string, CatalogRow>>,
  columns: Readonly<Record<string, readonly CatalogRow[]>>,
): FakeResponder {
  return (sql, params) => {
    const key = `${String(params[0])}.${String(params[1])}`;
    if (sql.includes("SYS.SYNONYMS")) {
      const row = synonyms[key];
      return { rows: row === undefined ? [] : [row] };
    }
    return sql.includes("SYS.TABLE_COLUMNS") ? { rows: columns[key] ?? [] } : {};
  };
}

async function openWith(responder: FakeResponder): Promise<{
  readonly connection: Connection;
  readonly driver: FakeHanaDriver;
}> {
  const driver = new FakeHanaDriver(responder);
  return { connection: await Connection.open(driver, sampleConnectionConfig()), driver };
}

describe("catalog: synonyms", () => {
  const TEMPLATE_USER_SYNONYM = {
    "SCHEMA_A.TEMPLATE_USER": { OBJECT_SCHEMA: "SCHEMA_B", OBJECT_NAME: "TEMPLATE_USER", OBJECT_TYPE: "TABLE" },
  };

  it("lists the columns of the table a synonym stands for", async () => {
    const { connection } = await openWith(
      synonymCatalog(TEMPLATE_USER_SYNONYM, { "SCHEMA_B.TEMPLATE_USER": TEMPLATE_USER_COLUMNS }),
    );

    await expect(listColumns(connection, "SCHEMA_A", "TEMPLATE_USER")).resolves.toEqual(
      TEMPLATE_USER_COLUMN_INFO,
    );
  });

  it("names the object a synonym stands for next to its columns", async () => {
    const { connection, driver } = await openWith(
      synonymCatalog(TEMPLATE_USER_SYNONYM, { "SCHEMA_B.TEMPLATE_USER": TEMPLATE_USER_COLUMNS }),
    );

    await expect(describeColumns(connection, "SCHEMA_A", "TEMPLATE_USER")).resolves.toEqual({
      columns: TEMPLATE_USER_COLUMN_INFO,
      synonymFor: { schema: "SCHEMA_B", name: "TEMPLATE_USER", type: "TABLE" },
    });
    const synonymLookup = driver.connections[0]?.execCalls.find((call) => call.sql.includes("SYS.SYNONYMS"));
    expect(synonymLookup?.sql).toContain("SYNONYM_NAME = ?");
    expect(synonymLookup?.params).toEqual(["SCHEMA_A", "TEMPLATE_USER"]);
  });

  it("describes PUBLIC.DUMMY through its public synonym", async () => {
    const { connection } = await openWith(
      synonymCatalog(
        { "PUBLIC.DUMMY": { OBJECT_SCHEMA: "SYS", OBJECT_NAME: "DUMMY", OBJECT_TYPE: "TABLE" } },
        {
          "SYS.DUMMY": [
            { COLUMN_NAME: "DUMMY", DATA_TYPE_NAME: "VARCHAR", LENGTH: 1, SCALE: null, IS_NULLABLE: "TRUE", POSITION: 1 },
          ],
        },
      ),
    );

    await expect(describeColumns(connection, "PUBLIC", "DUMMY")).resolves.toEqual({
      columns: [{ name: "DUMMY", dataType: "VARCHAR", length: 1, scale: undefined, nullable: true, position: 1 }],
      synonymFor: { schema: "SYS", name: "DUMMY", type: "TABLE" },
    });
  });

  it("follows a synonym of a synonym to the table", async () => {
    const { connection } = await openWith(
      synonymCatalog(
        {
          "SCHEMA_A.USERS": { OBJECT_SCHEMA: "SCHEMA_B", OBJECT_NAME: "USERS", OBJECT_TYPE: "SYNONYM" },
          "SCHEMA_B.USERS": { OBJECT_SCHEMA: "SCHEMA_C", OBJECT_NAME: "TEMPLATE_USER", OBJECT_TYPE: "TABLE" },
        },
        { "SCHEMA_C.TEMPLATE_USER": TEMPLATE_USER_COLUMNS },
      ),
    );

    await expect(describeColumns(connection, "SCHEMA_A", "USERS")).resolves.toEqual({
      columns: TEMPLATE_USER_COLUMN_INFO,
      synonymFor: { schema: "SCHEMA_C", name: "TEMPLATE_USER", type: "TABLE" },
    });
  });

  it("stops at a synonym cycle and at a target that shows no columns", async () => {
    const cycle = await openWith(
      synonymCatalog(
        {
          "SCHEMA_A.LOOP": { OBJECT_SCHEMA: "SCHEMA_B", OBJECT_NAME: "LOOP", OBJECT_TYPE: "SYNONYM" },
          "SCHEMA_B.LOOP": { OBJECT_SCHEMA: "SCHEMA_A", OBJECT_NAME: "LOOP", OBJECT_TYPE: "SYNONYM" },
        },
        {},
      ),
    );
    await expect(describeColumns(cycle.connection, "SCHEMA_A", "LOOP")).resolves.toEqual({
      columns: [],
      synonymFor: { schema: "SCHEMA_B", name: "LOOP", type: "SYNONYM" },
    });
    expect(cycle.driver.connections[0]?.execCalls).toHaveLength(4);

    const hidden = await openWith(synonymCatalog(TEMPLATE_USER_SYNONYM, {}));
    await expect(describeColumns(hidden.connection, "SCHEMA_A", "TEMPLATE_USER")).resolves.toEqual({
      columns: [],
      synonymFor: { schema: "SCHEMA_B", name: "TEMPLATE_USER", type: "TABLE" },
    });
  });

  it("reads SYS.SYNONYMS only when the name has no columns of its own", async () => {
    const { connection, driver } = await openCatalogConnection();

    await expect(describeColumns(connection, "APP", "ORDERS")).resolves.toEqual({
      columns: await listColumns(connection, "APP", "ORDERS"),
    });
    const sql = driver.connections[0]?.execCalls.map((call) => call.sql) ?? [];
    expect(sql.some((statement) => statement.includes("SYS.SYNONYMS"))).toBe(false);
  });

  it("treats an unreadable synonym row or a failing synonym lookup as no synonym", async () => {
    const odd = await openWith((sql) =>
      sql.includes("SYS.SYNONYMS") ? { rows: [{ ID: 1, NAME: "sample-row" }] } : {},
    );
    await expect(describeColumns(odd.connection, "APP", "MISSING")).resolves.toEqual({ columns: [] });

    const failing = await openWith((sql) =>
      sql.includes("SYS.SYNONYMS") ? { error: new QueryError("insufficient privilege", { databaseCode: 258 }) } : {},
    );
    await expect(describeColumns(failing.connection, "APP", "MISSING")).resolves.toEqual({ columns: [] });
  });
});
