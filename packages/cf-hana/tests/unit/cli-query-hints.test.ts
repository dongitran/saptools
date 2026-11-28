// cspell:words LASTEROR LASTERROR DUMMYY
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  enrichAndRethrowQueryError,
  renamedColumnsNote,
  rethrowWithPrivilegeHint,
} from "../../src/cli-query-hints.js";
import { HanaClient } from "../../src/client.js";
import { QueryError } from "../../src/errors.js";
import { ConnectionPool } from "../../src/pool.js";
import type { HanaClientInfo } from "../../src/types.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import type { FakeResponder, FakeResponse } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

const CLIENT_INFO: HanaClientInfo = {
  selector: "eu10/example-org/space-demo/app-demo",
  appName: "app-demo",
  host: "hana.example.internal",
  schema: "APP_SCHEMA",
  role: "runtime",
  driver: "fake",
  credentialSource: "live",
  bindingName: "hana-primary",
  bindingIndex: 0,
  availableBindingNames: ["hana-primary"],
};

const catalogResponder: FakeResponder = (sql) => {
  if (sql.includes("SYS.TABLES") && sql.includes("SYS.VIEWS")) {
    return {
      rows: [
        { SCHEMA_NAME: "APP_SCHEMA", OBJECT_NAME: "ORDERS", OBJECT_TYPE: "TABLE" },
        { SCHEMA_NAME: "APP_SCHEMA", OBJECT_NAME: "ORDER_ITEMS_VIEW", OBJECT_TYPE: "VIEW" },
      ],
      columns: [],
    };
  }
  return {};
};

function clientWith(responder: FakeResponder = catalogResponder): HanaClient {
  const pool = new ConnectionPool(new FakeHanaDriver(responder), sampleConnectionConfig());
  return new HanaClient(pool, CLIENT_INFO, "DB_USER");
}

function captureStderr(): { readonly text: () => string } {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array): boolean => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join("") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("renamedColumnsNote", () => {
  it("names each column that was renamed to keep a same-named value", () => {
    expect(
      renamedColumnsNote([
        { name: "ID", typeName: "NVARCHAR" },
        { name: "ID_2", typeName: "NVARCHAR", sourceName: "ID" },
        { name: "NAME", typeName: "NVARCHAR" },
        { name: "NAME_2", typeName: "NVARCHAR", sourceName: "NAME" },
      ]),
    ).toBe(
      "cf-hana: columns with the same name were renamed so no value is lost: " +
        "ID -> ID_2, NAME -> NAME_2. Use AS aliases to choose the names.",
    );
  });

  it("has nothing to say when no column was renamed", () => {
    expect(renamedColumnsNote([{ name: "ID", typeName: "INTEGER" }])).toBeUndefined();
  });
});

describe("enrichAndRethrowQueryError: LOB sort, group, and distinct hints", () => {
  it.each([
    ['invalid datatype: "MSG" LOB type in ORDER BY clause: line 1 col 45 (at pos 44)', 264],
    ['invalid datatype: "MSG" LOB type in GROUP BY clause: line 1 col 56 (at pos 55)', 264],
    ["invalid datatype: LOB type in distinct select clause: line 1 col 17 (at pos 16)", 264],
    ["inconsistent datatype: LOB type is not allowed in ORDER BY clause", 266],
    ["inconsistent datatype: LOB type is not allowed in GROUP BY clause", 274],
  ])("prints the LOB hint for %s", async (message, code) => {
    const stderr = captureStderr();
    const client = clientWith();
    const error = new QueryError(message, { databaseCode: code, sqlState: "HY000" });

    await expect(
      enrichAndRethrowQueryError(error, client, "SELECT ID FROM ORDERS ORDER BY MSG", false),
    ).rejects.toBe(error);
    expect(stderr.text()).toContain("TO_VARCHAR(<column>)");
    await client.close();
  });

  it("prints no LOB hint for an unrelated datatype failure that shares code 264", async () => {
    const stderr = captureStderr();
    const client = clientWith();
    const error = new QueryError("invalid datatype: cannot convert NVARCHAR to INTEGER", {
      databaseCode: 264,
      sqlState: "HY000",
    });

    await expect(
      enrichAndRethrowQueryError(error, client, "SELECT ID FROM ORDERS WHERE ID = 'x'", false),
    ).rejects.toBe(error);
    expect(stderr.text()).not.toContain("TO_VARCHAR(<column>)");
    await client.close();
  });
});

describe("enrichAndRethrowQueryError: insufficient-privilege guidance", () => {
  const MULTI_BINDING_INFO: HanaClientInfo = {
    ...CLIENT_INFO,
    schema: "SCHEMA_AI",
    bindingName: "hana-ai",
    bindingIndex: 0,
    availableBindingNames: ["hana-ai", "hana-background", "hana-integration"],
    availableBindings: [
      { index: 0, name: "hana-ai", schema: "SCHEMA_AI" },
      { index: 1, name: "hana-background", schema: "SCHEMA_BACKGROUND" },
      { index: 2, name: "hana-integration", schema: "SCHEMA_INTEGRATION" },
    ],
  };
  const privilegeError = (): QueryError =>
    new QueryError("insufficient privilege: Detailed info for this error can be found with guid", {
      databaseCode: 258,
    });

  function multiBindingClient(info: HanaClientInfo = MULTI_BINDING_INFO): HanaClient {
    const pool = new ConnectionPool(new FakeHanaDriver(catalogResponder), sampleConnectionConfig());
    return new HanaClient(pool, info, "DB_USER_RT");
  }

  it("names the binding whose schema the statement reads", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();
    const error = privilegeError();

    await expect(
      enrichAndRethrowQueryError(error, client, "SELECT COUNT(*) FROM SCHEMA_INTEGRATION.ORDERS", false),
    ).rejects.toBe(error);
    expect(stderr.text()).toContain(
      "cf-hana: binding hana-integration on this app uses schema SCHEMA_INTEGRATION; " +
        "retry with --binding hana-integration (no automatic retry was attempted).",
    );
    expect(stderr.text()).not.toContain("--binding hana-background");
    await client.close();
  });

  it("says so when no other binding uses the schema, listing each binding's schema", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();

    await expect(
      enrichAndRethrowQueryError(privilegeError(), client, "SELECT * FROM SCHEMA_ELSEWHERE.ORDERS", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(stderr.text()).toContain(
      "cf-hana: other HANA bindings on this app: hana-background (schema SCHEMA_BACKGROUND), " +
        "hana-integration (schema SCHEMA_INTEGRATION); none uses schema SCHEMA_ELSEWHERE.",
    );
    expect(stderr.text()).toContain("whose binding has the grant; no automatic retry was attempted.");
    expect(stderr.text()).not.toContain("retry with --binding");
    await client.close();
  });

  it("points at the role when the HDI design-time user cannot read its own schema", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient({ ...MULTI_BINDING_INFO, role: "hdi" });

    await expect(
      enrichAndRethrowQueryError(privilegeError(), client, "SELECT * FROM ORDERS", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(stderr.text()).toContain(
      "cf-hana: --role hdi connects as the HDI design-time user, which usually cannot read the " +
        "objects in schema SCHEMA_AI; leave out --role hdi to read them as the runtime user.",
    );
    await client.close();
  });

  const HDI_ONLY_HINT =
    "cf-hana: insufficient privilege for schema SCHEMA_AI as database user DB_USER_RT " +
    "(current binding: hana-ai).\n" +
    "cf-hana: --role hdi connects as the HDI design-time user, which usually cannot read the " +
    "objects in schema SCHEMA_AI; leave out --role hdi to read them as the runtime user.\n";

  it("gives only the role advice under --role hdi on the binding's own schema", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient({ ...MULTI_BINDING_INFO, role: "hdi" });

    await expect(
      enrichAndRethrowQueryError(privilegeError(), client, "SELECT * FROM ORDERS", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(stderr.text()).toBe(HDI_ONLY_HINT);
    await client.close();
  });

  it("does not send the HDI user to another binding that shares its schema", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient({
      ...MULTI_BINDING_INFO,
      role: "hdi",
      availableBindings: [
        ...(MULTI_BINDING_INFO.availableBindings ?? []),
        { index: 3, name: "hana-ai-reader", schema: "SCHEMA_AI" },
      ],
    });

    await expect(
      enrichAndRethrowQueryError(privilegeError(), client, "SELECT * FROM SCHEMA_AI.ORDERS", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(stderr.text()).toBe(HDI_ONLY_HINT);
    await client.close();
  });

  it("gives only the role advice when a catalog command hits the binding's own schema", () => {
    const stderr = captureStderr();
    const client = multiBindingClient({ ...MULTI_BINDING_INFO, role: "hdi" });
    const error = privilegeError();

    expect(() => rethrowWithPrivilegeHint(error, client, "SCHEMA_AI")).toThrow(error);
    expect(stderr.text()).toBe(HDI_ONLY_HINT);
  });

  it("keeps the binding advice under --role hdi for a schema the binding does not own", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient({ ...MULTI_BINDING_INFO, role: "hdi" });

    await expect(
      enrichAndRethrowQueryError(privilegeError(), client, "SELECT * FROM SCHEMA_BACKGROUND.JOBS", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(stderr.text()).not.toContain("--role hdi connects");
    expect(stderr.text()).toContain("retry with --binding hana-background");
    await client.close();
  });
});

describe("enrichAndRethrowQueryError: the schema an insufficient-privilege hint names", () => {
  const MULTI_BINDING_INFO: HanaClientInfo = {
    ...CLIENT_INFO,
    schema: "SCHEMA_AI",
    bindingName: "hana-ai",
    bindingIndex: 0,
    availableBindings: [
      { index: 0, name: "hana-ai", schema: "SCHEMA_AI" },
      { index: 1, name: "hana-background", schema: "SCHEMA_BACKGROUND" },
      { index: 2, name: "hana-integration", schema: "SCHEMA_INTEGRATION" },
    ],
  };
  const BACKGROUND_RETRY =
    "cf-hana: binding hana-background on this app uses schema SCHEMA_BACKGROUND; " +
    "retry with --binding hana-background (no automatic retry was attempted).";

  async function hintFor(sql: string, info: HanaClientInfo = MULTI_BINDING_INFO): Promise<string> {
    const stderr = captureStderr();
    const pool = new ConnectionPool(new FakeHanaDriver(catalogResponder), sampleConnectionConfig());
    const client = new HanaClient(pool, info, "DB_USER_RT");
    const error = new QueryError("insufficient privilege: Detailed info for this error can be found with guid", {
      databaseCode: 258,
    });
    await expect(enrichAndRethrowQueryError(error, client, sql, false)).rejects.toBe(error);
    await client.close();
    return stderr.text();
  }

  it("folds an unquoted lower-case schema the way HANA does", async () => {
    const text = await hintFor("select top 1 1 as x from schema_background.process_jobs");

    expect(text).toContain("insufficient privilege for schema SCHEMA_BACKGROUND as database user DB_USER_RT");
    expect(text).toContain(BACKGROUND_RETRY);
    expect(text).not.toContain("schema_background");
  });

  it("keeps the HDI note for the binding's own schema written in lower case", async () => {
    const text = await hintFor("select * from schema_ai.outbox_messages", {
      ...MULTI_BINDING_INFO,
      role: "hdi",
    });

    expect(text).toContain("insufficient privilege for schema SCHEMA_AI");
    expect(text).toContain("leave out --role hdi to read them as the runtime user.");
  });

  it("keeps a quoted schema exactly as written", async () => {
    const text = await hintFor('SELECT * FROM "schema_background".JOBS');

    expect(text).toContain("insufficient privilege for schema schema_background");
    expect(text).toContain("none uses schema schema_background.");
  });

  it.each([
    "SELECT TOP 1 1 AS X FROM SCHEMA_BACKGROUND.JOBS WHERE 1 IN (SELECT 1 FROM DUMMY)",
    "SELECT TOP 1 1 AS X FROM SCHEMA_BACKGROUND.JOBS B CROSS JOIN AI_CONFIGURATION A",
    "SELECT * FROM ORDERS O JOIN SCHEMA_BACKGROUND.JOBS J ON J.ID = O.ID",
  ])("names the schema another binding owns wherever the statement reads it: %s", async (sql) => {
    const text = await hintFor(sql);

    expect(text).toContain("insufficient privilege for schema SCHEMA_BACKGROUND");
    expect(text).toContain(BACKGROUND_RETRY);
    expect(text).not.toContain("schema SCHEMA_AI");
  });

  it.each([
    "SELECT * FROM SCHEMA_ELSEWHERE.A, SCHEMA_INTEGRATION.B",
    "SELECT * FROM SCHEMA_INTEGRATION.B, SCHEMA_ELSEWHERE.A",
  ])("prefers a schema another binding owns over one no binding uses: %s", async (sql) => {
    const text = await hintFor(sql);

    expect(text).toContain("insufficient privilege for schema SCHEMA_INTEGRATION");
    expect(text).toContain("retry with --binding hana-integration");
  });

  it.each([
    "SELECT * FROM SCHEMA_ELSEWHERE.ITEMS I JOIN ORDERS O ON I.ID = O.ID",
    "SELECT EXTRACT(YEAR FROM I.CREATED_AT), TRIM(' ' FROM I.NOTE) FROM SCHEMA_ELSEWHERE.ITEMS I",
  ])("names a schema outside this app's bindings before the binding's own: %s", async (sql) => {
    const text = await hintFor(sql);

    expect(text).toContain("insufficient privilege for schema SCHEMA_ELSEWHERE");
    expect(text).toContain("none uses schema SCHEMA_ELSEWHERE.");
  });

  it("names the binding's own schema when the statement reads nothing else", async () => {
    const text = await hintFor("SELECT * FROM ORDERS O JOIN SCHEMA_AI.ITEMS I ON I.ID = O.ID");

    expect(text).toContain("insufficient privilege for schema SCHEMA_AI");
    expect(text).toContain("none uses schema SCHEMA_AI.");
  });

  it.each([
    "SELECT * FROM ORDERS O JOIN SCHEMA_BACKGROUND.JOBS J ON J.ID = O.ID",
    "SELECT * FROM SCHEMA_BACKGROUND.JOBS J JOIN ORDERS O ON J.ID = O.ID",
  ])("looks past the binding's own schema even when another binding shares it: %s", async (sql) => {
    const text = await hintFor(sql, {
      ...MULTI_BINDING_INFO,
      availableBindings: [
        ...(MULTI_BINDING_INFO.availableBindings ?? []),
        { index: 3, name: "hana-ai-reader", schema: "SCHEMA_AI" },
      ],
    });

    expect(text).toContain(BACKGROUND_RETRY);
    expect(text).not.toContain("hana-ai-reader on this app");
  });

  it("still names a binding that shares the binding's own schema when nothing else is read", async () => {
    const text = await hintFor("SELECT * FROM ORDERS", {
      ...MULTI_BINDING_INFO,
      availableBindings: [
        ...(MULTI_BINDING_INFO.availableBindings ?? []),
        { index: 3, name: "hana-ai-reader", schema: "SCHEMA_AI" },
      ],
    });

    expect(text).toContain(
      "cf-hana: binding hana-ai-reader on this app uses schema SCHEMA_AI; retry with --binding hana-ai-reader",
    );
  });
});

describe("enrichAndRethrowQueryError: invalid column suggestions", () => {
  it("looks the table up under the folded names HANA resolved", async () => {
    const stderr = captureStderr();
    const client = clientWith((sql, params) => {
      if (sql.includes("SYS.TABLE_COLUMNS") && params[0] === "APP_SCHEMA" && params[1] === "ORDERS") {
        return {
          rows: [{ COLUMN_NAME: "IS_ACTIVE", DATA_TYPE_NAME: "BOOLEAN", LENGTH: null, SCALE: null, IS_NULLABLE: "TRUE", POSITION: 1 }],
          columns: [],
        };
      }
      return {};
    });
    const error = new QueryError("invalid column name: ISACTIVE: line 1 col 8 (at pos 7)", {
      databaseCode: 260,
      sqlState: "HY000",
    });

    await expect(
      enrichAndRethrowQueryError(error, client, "select isactive from app_schema.orders", false),
    ).rejects.toBe(error);
    expect(stderr.text()).toContain("Did you mean column:\n  IS_ACTIVE");
    await client.close();
  });
});

describe("enrichAndRethrowQueryError: missing table or view suggestions", () => {
  it("suggests the intended object for HANA Cloud's missing-object wording", async () => {
    const stderr = captureStderr();
    const client = clientWith();
    const error = new QueryError(
      "invalid table name:  Could not find table/view ORDER in schema APP_SCHEMA: line 1 col 15 (at pos 14)",
      { databaseCode: 259, sqlState: "HY000" },
    );

    await expect(
      enrichAndRethrowQueryError(error, client, "SELECT * FROM ORDER", true),
    ).rejects.toBe(error);
    expect(stderr.text()).toContain("Did you mean:\n  APP_SCHEMA.ORDERS (TABLE)");
    await client.close();
  });

  it("suggests the synonym one letter away from the missing name", async () => {
    const stderr = captureStderr();
    // Mirrors HANA: only a catalog read of SYS.SYNONYMS sees the synonym.
    const client = clientWith((sql) =>
      sql.includes("SYS.SYNONYMS")
        ? {
            rows: [
              { SCHEMA_NAME: "APP_SCHEMA", OBJECT_NAME: "ORDERS", OBJECT_TYPE: "TABLE" },
              { SCHEMA_NAME: "APP_SCHEMA", OBJECT_NAME: "TEMPLATE_USER", OBJECT_TYPE: "SYNONYM" },
            ],
          }
        : {},
    );
    const error = new QueryError(
      "invalid table name:  Could not find table/view TEMPLATE_USERS in schema APP_SCHEMA: line 1 col 15 (at pos 14)",
      { databaseCode: 259, sqlState: "HY000" },
    );

    await expect(
      enrichAndRethrowQueryError(error, client, "SELECT 1 FROM TEMPLATE_USERS", true),
    ).rejects.toBe(error);
    expect(stderr.text()).toBe("Did you mean:\n  APP_SCHEMA.TEMPLATE_USER (SYNONYM)\n");
    await client.close();
  });

  it("lists the schema the missing name was looked for in", async () => {
    const stderr = captureStderr();
    const client = clientWith((sql, params) =>
      sql.includes("SYS.SYNONYMS") && params[0] === "SCHEMA_OTHER"
        ? { rows: [{ SCHEMA_NAME: "SCHEMA_OTHER", OBJECT_NAME: "OUTBOX_MESSAGES", OBJECT_TYPE: "TABLE" }] }
        : {},
    );
    const error = new QueryError(
      "invalid table name:  Could not find table/view OUTBOX_MESSAGE in schema SCHEMA_OTHER: line 1 col 15 (at pos 14)",
      { databaseCode: 259, sqlState: "HY000" },
    );

    await expect(
      enrichAndRethrowQueryError(error, client, "SELECT * FROM SCHEMA_OTHER.OUTBOX_MESSAGE", true),
    ).rejects.toBe(error);
    expect(stderr.text()).toBe("Did you mean:\n  SCHEMA_OTHER.OUTBOX_MESSAGES (TABLE)\n");
    await client.close();
  });

  it("still suggests the binding's own objects for its schema written in another case", async () => {
    const stderr = captureStderr();
    const client = clientWith();
    const error = new QueryError(
      "invalid table name:  Could not find table/view ORDER in schema app_schema: line 1 col 15 (at pos 14)",
      { databaseCode: 259, sqlState: "HY000" },
    );

    await expect(
      enrichAndRethrowQueryError(error, client, 'SELECT * FROM "app_schema".ORDER', true),
    ).rejects.toBe(error);
    expect(stderr.text()).toContain("Did you mean:\n  APP_SCHEMA.ORDERS (TABLE)");
    await client.close();
  });
});

describe("enrichAndRethrowQueryError: column suggestions across the statement's tables", () => {
  const TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
    "APP_SCHEMA.OUTBOX": ["ID", "PAYLOAD", "STATUS"],
    "APP_SCHEMA.TARGETS": ["ID", "LASTERROR", "URL"],
    "SYS.DUMMY": ["DUMMY"],
  };

  function columnRows(names: readonly string[]): FakeResponse {
    return {
      rows: names.map((name, index) => ({
        COLUMN_NAME: name,
        DATA_TYPE_NAME: "NVARCHAR",
        LENGTH: 10,
        SCALE: null,
        IS_NULLABLE: "TRUE",
        POSITION: index + 1,
      })),
    };
  }

  function columnCatalog(failing?: string): { readonly client: HanaClient; readonly driver: FakeHanaDriver } {
    const driver = new FakeHanaDriver((sql, params) => {
      if (sql.includes("SYS.SYNONYMS")) {
        return params[0] === "PUBLIC" && params[1] === "DUMMY"
          ? { rows: [{ OBJECT_SCHEMA: "SYS", OBJECT_NAME: "DUMMY", OBJECT_TYPE: "TABLE" }] }
          : {};
      }
      if (!sql.includes("SYS.TABLE_COLUMNS")) {
        return {};
      }
      if (params[1] === failing) {
        return { error: new QueryError("insufficient privilege", { databaseCode: 258 }) };
      }
      return columnRows(TABLE_COLUMNS[`${String(params[0])}.${String(params[1])}`] ?? []);
    });
    const pool = new ConnectionPool(driver, sampleConnectionConfig());
    return { client: new HanaClient(pool, CLIENT_INFO, "DB_USER"), driver };
  }

  /** The tables whose columns were read, each once. */
  function tablesRead(driver: FakeHanaDriver): readonly string[] {
    const calls = driver.connections.flatMap((connection) => connection.execCalls);
    return [
      ...new Set(
        calls.filter((call) => call.sql.includes("SYS.TABLE_COLUMNS")).map((call) => String(call.params[1])),
      ),
    ];
  }

  const invalidColumn = (name: string): QueryError =>
    new QueryError(`invalid column name: ${name}: line 1 col 8 (at pos 7)`, {
      databaseCode: 260,
      sqlState: "HY000",
    });

  it.each([
    "SELECT LASTEROR FROM OUTBOX M JOIN TARGETS T ON 1 = 0",
    "SELECT LASTEROR FROM TARGETS T JOIN OUTBOX M ON 1 = 0",
  ])("consults every table of the join, whichever comes first: %s", async (sql) => {
    const stderr = captureStderr();
    const { client } = columnCatalog();
    const error = invalidColumn("LASTEROR");

    await expect(enrichAndRethrowQueryError(error, client, sql, false)).rejects.toBe(error);
    expect(stderr.text()).toBe("Did you mean column:\n  LASTERROR\n");
    await client.close();
  });

  it("strips the alias from the column and reads only the table the alias names", async () => {
    const stderr = captureStderr();
    const { client, driver } = columnCatalog();
    const error = invalidColumn("M.IDD");

    await expect(
      enrichAndRethrowQueryError(error, client, "SELECT M.IDD FROM OUTBOX M JOIN TARGETS T ON 1 = 0", false),
    ).rejects.toBe(error);
    expect(stderr.text()).toBe("Did you mean column:\n  ID\n");
    expect(tablesRead(driver)).toEqual(["OUTBOX"]);
    await client.close();
  });

  it("reads the columns of at most four tables", async () => {
    captureStderr();
    const { client, driver } = columnCatalog();

    await expect(
      enrichAndRethrowQueryError(invalidColumn("X"), client, "SELECT X FROM A1, A2, A3, A4, A5, A6", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(tablesRead(driver)).toEqual(["A1", "A2", "A3", "A4"]);
    await client.close();
  });

  it("keeps the other tables' suggestions when one table cannot be read", async () => {
    const stderr = captureStderr();
    const { client } = columnCatalog("OUTBOX");

    await expect(
      enrichAndRethrowQueryError(invalidColumn("LASTEROR"), client, "SELECT LASTEROR FROM TARGETS T JOIN OUTBOX M ON 1 = 0", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(stderr.text()).toBe("Did you mean column:\n  LASTERROR\n");
    await client.close();
  });

  it("reads an unqualified table the schema lacks as the public synonym HANA resolves it to", async () => {
    const stderr = captureStderr();
    const { client } = columnCatalog();

    await expect(
      enrichAndRethrowQueryError(invalidColumn("DUMMYY"), client, "SELECT DUMMYY FROM DUMMY", false),
    ).rejects.toBeInstanceOf(QueryError);
    expect(stderr.text()).toBe("Did you mean column:\n  DUMMY\n");
    await client.close();
  });
});

describe("enrichAndRethrowQueryError: syntax errors at the automatic row cap", () => {
  const syntaxError = (near: string): QueryError =>
    new QueryError(`sql syntax error: incorrect syntax near "${near}": line 1 col 27 (at pos 26)`, {
      databaseCode: 257,
      sqlState: "42000",
    });
  const note = (limit: number): string =>
    `cf-hana: the automatic row cap added LIMIT ${String(limit)} to this statement; the syntax error is ` +
    "most likely in your SQL just before that LIMIT. Pass --no-auto-limit to send the statement unchanged.\n";

  async function hintFor(error: QueryError, sql: string, autoLimit?: number | false): Promise<string> {
    const stderr = captureStderr();
    const client = clientWith();
    await expect(enrichAndRethrowQueryError(error, client, sql, false, autoLimit)).rejects.toBe(error);
    await client.close();
    return stderr.text();
  }

  it("explains a syntax error at the LIMIT the row cap appended", async () => {
    await expect(hintFor(syntaxError("LIMIT"), "SELECT 1 FROM DUMMY WHERE", 100)).resolves.toBe(note(101));
  });

  it("names the LIMIT that --limit makes", async () => {
    await expect(hintFor(syntaxError("LIMIT"), "SELECT * FROM ORDERS ORDER BY", 5)).resolves.toBe(note(6));
  });

  it.each<readonly [string, string, number | false | undefined]>([
    ["the statement has a LIMIT of its own", "SELECT 1 FROM DUMMY LIMIT", 100],
    ["the row cap is off", "SELECT 1 FROM DUMMY WHERE", false],
    ["the caller does not say what the row cap is", "SELECT 1 FROM DUMMY WHERE", undefined],
  ])("adds nothing when %s", async (_case, sql, autoLimit) => {
    await expect(hintFor(syntaxError("LIMIT"), sql, autoLimit)).resolves.toBe("");
  });

  it("adds nothing for a syntax error somewhere else", async () => {
    await expect(hintFor(syntaxError("FORM"), "SELECT 1 FORM DUMMY", 100)).resolves.toBe("");
  });
});
