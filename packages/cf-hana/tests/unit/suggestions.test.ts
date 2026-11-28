// cspell:words NOWAIT LASTEROR LASTERROR ADMINSERVICE AISECTION AUDITLOG AUDITLOGS USRE SERIVCE ORDERA ORDERB ORDERC
import { describe, expect, it } from "vitest";

import { QueryError } from "../../src/errors.js";
import type { CatalogObjectInfo } from "../../src/metadata-cache.js";
import {
  formatColumnSuggestions,
  formatSuggestions,
  rankCatalogSuggestions,
  rankNameSuggestions,
} from "../../src/suggestion-ranking.js";
import {
  extractInvalidColumnNameFromError,
  extractInvalidColumnReferenceFromError,
  extractMissingObjectName,
  extractMissingObjectNameFromError,
  extractReferencedObjectNames,
  extractReferencedTables,
  isInvalidCatalogObjectError,
  tablesForColumn,
} from "../../src/suggestions.js";

const candidates = [
  { schema: "APP_SCHEMA", name: "MISSING_TABLE_FIXED", type: "TABLE" as const },
  { schema: "APP_SCHEMA", name: "MISSING_TABLE_VIEW", type: "VIEW" as const },
  { schema: "APP_SCHEMA", name: "STATUS_ITEM", type: "TABLE" as const },
  { schema: "OTHER_SCHEMA", name: "MISSING_TABLE", type: "TABLE" as const },
];

describe("invalid catalog object suggestions", () => {
  it("detects HANA invalid object failures conservatively", () => {
    expect(isInvalidCatalogObjectError(new QueryError("invalid table name", { sqlState: "42S02" }))).toBe(true);
    expect(isInvalidCatalogObjectError(new QueryError("syntax error"))).toBe(false);
    expect(isInvalidCatalogObjectError(new Error("invalid table name"))).toBe(false);
  });

  it("prefers conservative missing object extraction from HANA error text", () => {
    expect(
      extractMissingObjectNameFromError(
        new QueryError(
          "invalid table name: \"APP_SCHEMA\".\"Missing Table\"",
          { sqlState: "42S02" },
        ),
      ),
    ).toEqual({ schema: "APP_SCHEMA", name: "Missing Table" });
    expect(
      extractMissingObjectNameFromError(
        new QueryError("table APP_SCHEMA.MISSING_TABLE does not exist", { sqlState: "42S02" }),
      ),
    ).toEqual({ schema: "APP_SCHEMA", name: "MISSING_TABLE" });
    expect(extractMissingObjectNameFromError(new Error("invalid table name: ORDERS"))).toBeUndefined();
  });

  it.each([
    [
      "invalid table name:  Could not find table/view ORDER_ITEM in schema APP_SCHEMA: line 1 col 15 (at pos 14)",
      { schema: "APP_SCHEMA", name: "ORDER_ITEM" },
    ],
    [
      "invalid table name:  Could not find table/view order_items in schema APP_SCHEMA: line 1 col 15 (at pos 14)",
      { schema: "APP_SCHEMA", name: "order_items" },
    ],
    [
      "invalid table name:  Could not find table/view Order Items in schema App Schema: line 1 col 15 (at pos 14)",
      { schema: "App Schema", name: "Order Items" },
    ],
    [
      "invalid table name: Could not find table/view ORDER_ITEM in schema APP_SCHEMA",
      { schema: "APP_SCHEMA", name: "ORDER_ITEM" },
    ],
  ])("extracts the object and schema from HANA Cloud wording: %s", (message, expected) => {
    const error = new QueryError(message, { sqlState: "HY000", databaseCode: 259 });

    expect(isInvalidCatalogObjectError(error)).toBe(true);
    expect(extractMissingObjectNameFromError(error)).toEqual(expected);
  });

  it.each([
    "invalid table name:  Could not find table/view ORDER_ITEM: line 1 col 15 (at pos 14)",
    "invalid table name:  Could not find table/view ORDER_ITEM in schema : line 1 col 15 (at pos 14)",
  ])("returns no name, never the word 'Could', when HANA Cloud wording lacks a schema: %s", (message) => {
    const error = new QueryError(message, { sqlState: "HY000", databaseCode: 259 });

    expect(extractMissingObjectNameFromError(error)).toBeUndefined();
  });

  it("ranks the intended object first for a HANA Cloud missing-object error", () => {
    const requested = extractMissingObjectNameFromError(
      new QueryError(
        "invalid table name:  Could not find table/view STATUS_ITEMS_ARCHIVE in schema APP_SCHEMA: line 1 col 15 (at pos 14)",
        { sqlState: "HY000", databaseCode: 259 },
      ),
    );

    expect(requested).toBeDefined();
    expect(rankCatalogSuggestions(requested ?? { name: "" }, candidates)[0]?.name).toBe("STATUS_ITEM");
  });

  it.each([
    ["select *\n\n\n From \n\n MISSING_TABLE\n where ID = ?", "MISSING_TABLE", undefined],
    ["SELECT t.ID FROM /* leading table comment */ APP_SCHEMA.MISSING_TABLE t WHERE t.STATUS = 'FROM nope'", "MISSING_TABLE", "APP_SCHEMA"],
    ["UPDATE\n APP_SCHEMA\n .\n MISSING_TABLE\nSET STATUS = ? WHERE ID = ?", "MISSING_TABLE", "APP_SCHEMA"],
    ["INSERT\nINTO \"APP_SCHEMA\".\"MISSING_TABLE\" (ID, STATUS) VALUES (?, ?)", "MISSING_TABLE", "APP_SCHEMA"],
    ["DELETE\nFROM\n APP_SCHEMA.MISSING_TABLE WHERE ID = ?", "MISSING_TABLE", "APP_SCHEMA"],
    ["MERGE\nINTO\nAPP_SCHEMA.MISSING_TABLE AS target USING SOURCE_TABLE AS source ON target.ID = source.ID WHEN MATCHED THEN UPDATE SET STATUS = source.STATUS", "MISSING_TABLE", "APP_SCHEMA"],
    ["TRUNCATE TABLE APP_SCHEMA.MISSING_TABLE", "MISSING_TABLE", "APP_SCHEMA"],
    // HANA upper-cases unquoted identifiers, so this names APP_SCHEMA.MISSING_TABLE.
    ["SeLeCt t.ID FrOm App_Schema.Missing_Table t", "MISSING_TABLE", "APP_SCHEMA"],
    ["SELECT * FROM EXISTING_TABLE e LEFT OUTER JOIN APP_SCHEMA.MISSING_TABLE m ON m.ID = e.ID", "MISSING_TABLE", "APP_SCHEMA"],
    ["SELECT * FROM EXISTING_TABLE e, MISSING_TABLE m WHERE e.ID = m.ID", "MISSING_TABLE", undefined],
    ["SELECT ID FROM EXISTING_TABLE UNION ALL SELECT ID FROM MISSING_TABLE", "MISSING_TABLE", undefined],
    ["SELECT * FROM ( SELECT * FROM MISSING_TABLE ) derived_alias", "MISSING_TABLE", undefined],
    ["SELECT * FROM \"APP_SCHEMA\".\"my.service::MissingEntity\"", "my.service::MissingEntity", "APP_SCHEMA"],
    ["SELECT * FROM \"APP_SCHEMA\".\"Name \"\"With Quote\"\"\"", "Name \"With Quote\"", "APP_SCHEMA"],
    ["SELECT *\r\nFROM -- table comes next\r\n MISSING_TABLE", "MISSING_TABLE", undefined],
  ])("extracts %s", (sql, name, schema) => {
    expect(extractMissingObjectName(sql)).toEqual(schema === undefined ? { name } : { schema, name });
  });

  it("skips strings, CTE references, derived aliases, and function-like FROM expressions", () => {
    expect(extractMissingObjectName("SELECT 'FROM MISSING_TABLE' AS TEXT_VALUE FROM EXISTING_TABLE WHERE NOTE = 'JOIN OTHER_MISSING_TABLE'")).toEqual({ name: "EXISTING_TABLE" });
    expect(extractMissingObjectName("WITH MISSING_TABLE AS (SELECT * FROM EXISTING_TABLE) SELECT * FROM MISSING_TABLE")).toEqual({ name: "EXISTING_TABLE" });
    expect(extractMissingObjectName("SELECT * FROM MISSING_TABLE_FUNCTION(?)")).toBeUndefined();
  });

  it.each([
    [
      "select top 1 1 as x from schema_background.process_background_jobs",
      { schema: "SCHEMA_BACKGROUND", name: "PROCESS_BACKGROUND_JOBS" },
    ],
    ['SELECT * FROM "app_schema".orders', { schema: "app_schema", name: "ORDERS" }],
    ['select * from app_schema."Order Items"', { schema: "APP_SCHEMA", name: "Order Items" }],
    ["select * from orders", { name: "ORDERS" }],
  ])("reads %s with unquoted names folded to upper case, as HANA resolves them", (sql, expected) => {
    expect(extractMissingObjectName(sql)).toEqual(expected);
  });

  it("matches a CTE reference by its folded name, as HANA does", () => {
    expect(
      extractMissingObjectName("WITH recent AS (SELECT * FROM ORDERS) SELECT * FROM RECENT"),
    ).toEqual({ name: "ORDERS" });
    expect(
      extractMissingObjectName('WITH "recent" AS (SELECT * FROM ORDERS) SELECT * FROM recent'),
    ).toEqual({ name: "RECENT" });
  });

  it("keeps the names in HANA's own error text exactly as HANA printed them", () => {
    expect(
      extractMissingObjectNameFromError(
        new QueryError("table app_schema.missing_table does not exist", { sqlState: "42S02" }),
      ),
    ).toEqual({ schema: "app_schema", name: "missing_table" });
  });

  it("ranks schema-qualified, plural, prefix, and view suggestions deterministically", () => {
    expect(rankCatalogSuggestions({ schema: "APP_SCHEMA", name: "MISSING_TABLE" }, candidates).map((item) => item.name)).toEqual([
      "MISSING_TABLE_VIEW",
      "MISSING_TABLE_FIXED",
    ]);
    expect(rankCatalogSuggestions({ name: "STATUS_ITEMS" }, candidates)[0]?.name).toBe("STATUS_ITEM");
    expect(rankCatalogSuggestions({ name: "ZZZ" }, candidates)).toEqual([]);
  });
});


describe("extractReferencedObjectNames", () => {
  it.each([
    [
      "SELECT TOP 1 1 AS X FROM SCHEMA_BACKGROUND.JOBS WHERE 1 IN (SELECT 1 FROM DUMMY)",
      [{ schema: "SCHEMA_BACKGROUND", name: "JOBS" }, { name: "DUMMY" }],
    ],
    [
      "SELECT TOP 1 1 AS X FROM SCHEMA_BACKGROUND.JOBS B CROSS JOIN AI_CONFIGURATION A",
      [{ schema: "SCHEMA_BACKGROUND", name: "JOBS" }, { name: "AI_CONFIGURATION" }],
    ],
    [
      "select * from sales.orders as o, archive.orders as a where o.id = a.id",
      [{ schema: "SALES", name: "ORDERS" }, { schema: "ARCHIVE", name: "ORDERS" }],
    ],
    [
      "WITH R AS (SELECT * FROM S.T) SELECT * FROM R JOIN U.V ON 1 = 1",
      [{ schema: "S", name: "T" }, { schema: "U", name: "V" }],
    ],
    [
      "INSERT INTO TARGET.T (A) SELECT A FROM SOURCE.S",
      [{ schema: "TARGET", name: "T" }, { schema: "SOURCE", name: "S" }],
    ],
    [
      "SELECT * FROM SALES.A, (SELECT 1 AS ONE FROM DUMMY) D, SALES.B",
      [{ schema: "SALES", name: "A" }, { name: "DUMMY" }, { schema: "SALES", name: "B" }],
    ],
    [
      "SELECT * FROM (SELECT 1 AS ONE FROM DUMMY) AS D, SALES.B",
      [{ name: "DUMMY" }, { schema: "SALES", name: "B" }],
    ],
    [
      "SELECT * FROM SERIES_GENERATE_INTEGER(1, 0, 10) S, SALES.B",
      [{ schema: "SALES", name: "B" }],
    ],
    [
      "SELECT * FROM SALES.ORDERS FOR UPDATE NOWAIT",
      [{ schema: "SALES", name: "ORDERS" }],
    ],
    [
      "UPSERT OTHER_SCHEMA.X VALUES (1) WITH PRIMARY KEY",
      [{ schema: "OTHER_SCHEMA", name: "X" }],
    ],
    [
      "upsert other_schema.x (a) select a from source.s",
      [{ schema: "OTHER_SCHEMA", name: "X" }, { schema: "SOURCE", name: "S" }],
    ],
    [
      "REPLACE OTHER_SCHEMA.X VALUES (1)",
      [{ schema: "OTHER_SCHEMA", name: "X" }],
    ],
    [
      "MERGE INTO SALES.T USING OTHER_SCHEMA.X S ON SALES.T.ID = S.ID WHEN MATCHED THEN UPDATE SET A = S.A",
      [{ schema: "SALES", name: "T" }, { schema: "OTHER_SCHEMA", name: "X" }],
    ],
    [
      "SELECT REPLACE(NOTE, 'a', 'b') AS N FROM SALES.ORDERS",
      [{ schema: "SALES", name: "ORDERS" }],
    ],
  ])("lists every table %s reads or writes, in order", (sql, expected) => {
    expect(extractReferencedObjectNames(sql)).toEqual(expected);
  });

  it("does not take the FROM inside EXTRACT or TRIM for a table", () => {
    expect(
      extractReferencedObjectNames(
        "SELECT EXTRACT(YEAR FROM o.CREATED_AT), TRIM(' ' FROM o.NOTE) FROM SALES.ORDERS o",
      ),
    ).toEqual([{ schema: "SALES", name: "ORDERS" }]);
  });

  it("finds no table in a statement that names none", () => {
    expect(extractReferencedObjectNames("CALL SALES.RECALCULATE()")).toEqual([]);
  });

  it("keeps the last table as the one a failing statement most likely meant", () => {
    expect(
      extractMissingObjectName("select * from sales.orders as o, archive.orders as a"),
    ).toEqual({ schema: "ARCHIVE", name: "ORDERS" });
  });
});

describe("invalid column suggestions", () => {
  it("extracts invalid HANA column names", () => {
    expect(
      extractInvalidColumnNameFromError(
        new QueryError("invalid column name: ISACTIVE: line 1 col 38 (at pos 37)", {
          databaseCode: 260,
        }),
      ),
    ).toBe("ISACTIVE");
    expect(extractInvalidColumnNameFromError(new Error("invalid column name: ISACTIVE"))).toBeUndefined();
  });

  it("ranks and formats close column names", () => {
    const columns = [
      { name: "ID" },
      { name: "IS_ACTIVE" },
      { name: "SCOPE_NAME" },
    ];
    const ranked = rankNameSuggestions("ISACTIVE", columns);
    expect(ranked.map((column) => column.name)).toEqual(["IS_ACTIVE"]);
    expect(formatColumnSuggestions(ranked)).toBe("Did you mean column:\n  IS_ACTIVE");
  });

  it.each([
    ["invalid column name: M.IDD: line 1 col 8 (at pos 7)", { qualifier: ["M"], name: "IDD" }],
    ['invalid column name: "M"."IDD": line 1 col 8 (at pos 7)', { qualifier: ["M"], name: "IDD" }],
    ["invalid column name: SCHEMA_A.OUTBOX.IDD: line 1 col 8 (at pos 7)", { qualifier: ["SCHEMA_A", "OUTBOX"], name: "IDD" }],
    ["invalid column name: ISACTIVE: line 1 col 38 (at pos 37)", { qualifier: [], name: "ISACTIVE" }],
    ["invalid column name: ISACTIVE", { qualifier: [], name: "ISACTIVE" }],
    ["invalid column name: my col: line 1 col 8 (at pos 7)", { qualifier: [], name: "my col" }],
  ])("splits the qualifier from the column HANA names in %s", (message, expected) => {
    const error = new QueryError(message, { databaseCode: 260 });

    expect(extractInvalidColumnReferenceFromError(error)).toEqual(expected);
  });

  it("reads the column without its qualifier, so M.IDD is scored as IDD", () => {
    const error = new QueryError("invalid column name: M.IDD: line 1 col 8 (at pos 7)", { databaseCode: 260 });

    expect(extractInvalidColumnNameFromError(error)).toBe("IDD");
    expect(rankNameSuggestions("IDD", [{ name: "ID" }, { name: "PAYLOAD" }]).map((column) => column.name)).toEqual([
      "ID",
    ]);
    expect(extractInvalidColumnReferenceFromError(new Error("invalid column name: M.IDD"))).toBeUndefined();
    expect(extractInvalidColumnReferenceFromError(new QueryError("invalid column name: ", { databaseCode: 260 }))).toBeUndefined();
  });
});

describe("extractReferencedTables", () => {
  it.each([
    [
      "SELECT LASTEROR FROM OUTBOX M JOIN TARGETS T ON 1 = 0",
      [{ name: "OUTBOX", alias: "M" }, { name: "TARGETS", alias: "T" }],
    ],
    [
      'select m.idd from schema_a.outbox as m, "Targets" "t"',
      [{ schema: "SCHEMA_A", name: "OUTBOX", alias: "M" }, { name: "Targets", alias: "t" }],
    ],
    ["SELECT * FROM OUTBOX ORDER BY ID", [{ name: "OUTBOX" }]],
    ["SELECT * FROM OUTBOX WHERE ID = 1 GROUP BY ID", [{ name: "OUTBOX" }]],
    ["SELECT * FROM OUTBOX FOR UPDATE", [{ name: "OUTBOX" }]],
    ["SELECT * FROM OUTBOX LIMIT 5", [{ name: "OUTBOX" }]],
    ["SELECT * FROM OUTBOX UNION ALL SELECT * FROM TARGETS", [{ name: "OUTBOX" }, { name: "TARGETS" }]],
    ["INSERT INTO OUTBOX SELECT * FROM TARGETS", [{ name: "OUTBOX" }, { name: "TARGETS" }]],
  ])("reads each table of %s with the alias HANA resolves", (sql, expected) => {
    expect(extractReferencedTables(sql)).toEqual(expected);
  });
});

describe("tablesForColumn", () => {
  const JOIN = "SELECT M.IDD FROM OUTBOX M JOIN SCHEMA_B.TARGETS T ON 1 = 0 JOIN OUTBOX O ON 1 = 0";

  it("names every table of the statement once, in order, for an unqualified column", () => {
    expect(tablesForColumn(JOIN, [])).toEqual([
      { name: "OUTBOX" },
      { schema: "SCHEMA_B", name: "TARGETS" },
    ]);
  });

  it.each([
    [["M"], [{ name: "OUTBOX" }]],
    [["T"], [{ schema: "SCHEMA_B", name: "TARGETS" }]],
    [["TARGETS"], [{ schema: "SCHEMA_B", name: "TARGETS" }]],
    [["t"], [{ schema: "SCHEMA_B", name: "TARGETS" }]],
    [["SCHEMA_A", "OUTBOX"], [{ schema: "SCHEMA_A", name: "OUTBOX" }]],
  ])("keeps only the table the qualifier %j names", (qualifier, expected) => {
    expect(tablesForColumn(JOIN, qualifier)).toEqual(expected);
  });

  it("falls back to every table when the qualifier names none of them", () => {
    expect(tablesForColumn("SELECT D.X FROM (SELECT * FROM OUTBOX) D", ["D"])).toEqual([{ name: "OUTBOX" }]);
  });
});

describe("suggestion scoring", () => {
  const CAP_PREFIX = "CORE_SERVICE_ADMIN_ADMINSERVICE_";
  const siblings: readonly CatalogObjectInfo[] = [
    "USER",
    "AISECTION",
    "AUDITLOGS",
    "ROLES",
    "SETTINGS",
    "TENANTS",
  ].map((suffix) => ({ schema: "SCHEMA_A", name: `${CAP_PREFIX}${suffix}`, type: "TABLE" }));

  it("suggests no sibling that shares only a long namespace prefix", () => {
    expect(rankCatalogSuggestions({ schema: "SCHEMA_A", name: `${CAP_PREFIX}ZZZZZ` }, siblings)).toEqual([]);
  });

  it.each([
    [`${CAP_PREFIX}USRE`, `${CAP_PREFIX}USER`],
    [`${CAP_PREFIX}AUDITLOG`, `${CAP_PREFIX}AUDITLOGS`],
    [`CORE_SERIVCE_ADMIN_ADMINSERVICE_USRE`, `${CAP_PREFIX}USER`],
  ])("still suggests the sibling a typo in %s points at", (requested, expected) => {
    expect(rankCatalogSuggestions({ schema: "SCHEMA_A", name: requested }, siblings)[0]?.name).toBe(expected);
  });

  it.each([
    ["OUTBOX_MESSAGE", "OUTBOX_MESSAGES"],
    ["OUTBOX_MESSAGES", "OUTBOX_MESSAGE"],
    ["TEMPLATE_USERS", "TEMPLATE_USER"],
    ["CATEGORY", "CATEGORIES"],
    ["CATEGORIES", "CATEGORY"],
    ["outbox_messages", "OUTBOX_MESSAGES"],
    ["ORDERS#", "ORDERS"],
    ["ORDER$ITEMS", "ORDER_ITEMS"],
  ])("keeps suggesting a close name: %s -> %s", (requested, expected) => {
    const candidates: readonly CatalogObjectInfo[] = [
      { schema: "SCHEMA_A", name: expected, type: "TABLE" },
      { schema: "SCHEMA_A", name: "AUDIT_LOG", type: "TABLE" },
    ];

    expect(rankCatalogSuggestions({ schema: "SCHEMA_A", name: requested }, candidates).map((item) => item.name)).toEqual([
      expected,
    ]);
  });

  it.each([
    ["LASTEROR", "LASTERROR"],
    ["CREATED_AT", "CREATED_ON"],
    ["IDD", "ID"],
  ])("keeps suggesting a close column: %s -> %s", (requested, expected) => {
    expect(rankNameSuggestions(requested, [{ name: expected }, { name: "PAYLOAD" }]).map((column) => column.name)).toEqual([
      expected,
    ]);
  });

  it("never suggests the very name HANA could not find", () => {
    const candidates: readonly CatalogObjectInfo[] = [
      { schema: "SCHEMA_A", name: "TEMPLATE_USER", type: "SYNONYM" },
      { schema: "SCHEMA_A", name: "TEMPLATE_USERS", type: "TABLE" },
    ];

    expect(rankCatalogSuggestions({ schema: "SCHEMA_A", name: "TEMPLATE_USER" }, candidates).map((item) => item.name)).toEqual([
      "TEMPLATE_USERS",
    ]);
    expect(rankCatalogSuggestions({ name: "TEMPLATE_USER" }, candidates).map((item) => item.name)).toEqual([
      "TEMPLATE_USERS",
    ]);
  });

  it("suggests nothing for a name with no letters or digits", () => {
    expect(rankCatalogSuggestions({ name: "#" }, [{ schema: "S", name: "$", type: "TABLE" }])).toEqual([]);
  });

  it("orders equally close names as tables, then views, then synonyms", () => {
    const tied: readonly CatalogObjectInfo[] = [
      { schema: "SCHEMA_A", name: "ORDERC", type: "TABLE" },
      { schema: "SCHEMA_A", name: "ORDERB", type: "VIEW" },
      { schema: "SCHEMA_A", name: "ORDERA", type: "SYNONYM" },
    ];
    const expected = ["ORDERC", "ORDERB", "ORDERA"];

    expect(rankCatalogSuggestions({ name: "ORDER" }, tied).map((item) => item.name)).toEqual(expected);
    expect(rankCatalogSuggestions({ name: "ORDER" }, [...tied].reverse()).map((item) => item.name)).toEqual(expected);
  });

  it("labels a synonym in the suggestion list", () => {
    expect(formatSuggestions([{ schema: "SCHEMA_A", name: "TEMPLATE_USER", type: "SYNONYM" }])).toBe(
      "Did you mean:\n  SCHEMA_A.TEMPLATE_USER (SYNONYM)",
    );
  });
});
