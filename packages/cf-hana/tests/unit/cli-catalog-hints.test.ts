import { afterEach, describe, expect, it, vi } from "vitest";

import {
  enrichAndRethrowCountError,
  printColumnsListingHint,
  printEmptyColumnsHint,
  printEmptyTablesHint,
} from "../../src/cli-catalog-hints.js";
import { HanaClient } from "../../src/client.js";
import { QueryError } from "../../src/errors.js";
import { ConnectionPool } from "../../src/pool.js";
import type { HanaClientInfo } from "../../src/types.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import type { FakeResponder } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

const CLIENT_INFO: HanaClientInfo = {
  selector: "eu10/example-org/space-demo/app-demo",
  appName: "app-demo",
  host: "hana.example.internal",
  schema: "APP_SCHEMA",
  role: "runtime",
  driver: "fake",
  credentialSource: "live",
};

// Mirrors HANA: catalog views answer only for the exact (case-sensitive) schema name.
const catalogResponder: FakeResponder = (sql, params) => {
  if (sql.includes("SYS.SCHEMAS")) {
    return {
      rows: [{ SCHEMA_NAME: "APP_SCHEMA" }, { SCHEMA_NAME: "SYS" }],
      columns: [{ name: "SCHEMA_NAME", typeName: "NVARCHAR" }],
    };
  }
  if (sql.includes("SYS.TABLES") && sql.includes("SYS.VIEWS")) {
    return {
      rows:
        params[0] === "APP_SCHEMA"
          ? [
              { SCHEMA_NAME: "APP_SCHEMA", OBJECT_NAME: "ORDERS", OBJECT_TYPE: "TABLE" },
              { SCHEMA_NAME: "APP_SCHEMA", OBJECT_NAME: "ORDERS_VIEW", OBJECT_TYPE: "VIEW" },
            ]
          : [],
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

describe("printEmptyTablesHint", () => {
  it("points at the differently-cased schema that does exist", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyTablesHint(client, "app_schema");

    expect(stderr.text()).toBe(
      'cf-hana: no tables visible in schema "app_schema"; schema names are case-sensitive - did you mean "APP_SCHEMA"?\n',
    );
    await client.close();
  });

  it("states only that nothing was found when no schema name is close", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyTablesHint(client, "ARCHIVE");

    expect(stderr.text()).toBe('cf-hana: no tables visible in schema "ARCHIVE"\n');
    await client.close();
  });

  it("still prints the note when the schema lookup itself fails", async () => {
    const stderr = captureStderr();
    const client = clientWith(() => ({ error: new QueryError("insufficient privilege", { databaseCode: 258 }) }));

    await printEmptyTablesHint(client, "app_schema");

    expect(stderr.text()).toBe('cf-hana: no tables visible in schema "app_schema"\n');
    await client.close();
  });
});

describe("empty listings under --role hdi", () => {
  const HDI_NOTE =
    "cf-hana: --role hdi connects as the HDI design-time user, which usually cannot see the " +
    "objects in schema APP_SCHEMA; leave out --role hdi to list them as the runtime user";

  function hdiClient(): HanaClient {
    const pool = new ConnectionPool(new FakeHanaDriver(() => ({})), sampleConnectionConfig());
    return new HanaClient(pool, { ...CLIENT_INFO, role: "hdi" }, "DB_USER_DT");
  }

  it("explains an empty table listing of the binding's own schema", async () => {
    const stderr = captureStderr();
    const client = hdiClient();

    await printEmptyTablesHint(client, "APP_SCHEMA");

    expect(stderr.text()).toContain('no tables visible in schema "APP_SCHEMA"');
    expect(stderr.text()).toContain(HDI_NOTE);
    await client.close();
  });

  it("explains an empty column listing in the binding's own schema", async () => {
    const stderr = captureStderr();
    const client = hdiClient();

    await printEmptyColumnsHint(client, "APP_SCHEMA", "ORDERS");

    expect(stderr.text()).toContain(HDI_NOTE);
    await client.close();
  });

  it("says nothing about the role for the runtime user", async () => {
    const stderr = captureStderr();
    const client = clientWith(() => ({}));

    await printEmptyTablesHint(client, "APP_SCHEMA");

    expect(stderr.text()).not.toContain("--role hdi");
    await client.close();
  });
});

describe("empty listings of a schema another binding of the app uses", () => {
  const MULTI_BINDING_INFO: HanaClientInfo = {
    ...CLIENT_INFO,
    bindingName: "hana-ai",
    bindingIndex: 0,
    availableBindings: [
      { index: 0, name: "hana-ai", schema: "APP_SCHEMA" },
      { index: 1, name: "hana-background", schema: "SCHEMA_BACKGROUND" },
      { index: 2, name: "audit log", schema: "SCHEMA_AUDIT" },
      { index: 3, schema: "SCHEMA_UNNAMED" },
    ],
  };
  const BACKGROUND_RETRY =
    "cf-hana: binding hana-background on this app uses schema SCHEMA_BACKGROUND; " +
    "retry with --binding hana-background";

  function multiBindingClient(info: HanaClientInfo = MULTI_BINDING_INFO): HanaClient {
    const pool = new ConnectionPool(new FakeHanaDriver(catalogResponder), sampleConnectionConfig());
    return new HanaClient(pool, info, "DB_USER");
  }

  it("names that binding for an empty table listing", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();

    await printEmptyTablesHint(client, "SCHEMA_BACKGROUND");

    expect(stderr.text()).toBe(
      `cf-hana: no tables visible in schema "SCHEMA_BACKGROUND"\n${BACKGROUND_RETRY}\n`,
    );
    await client.close();
  });

  it("names that binding for an empty column listing", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();

    await printEmptyColumnsHint(client, "SCHEMA_BACKGROUND", "JOBS");

    expect(stderr.text()).toBe(
      `cf-hana: no table, view or synonym "JOBS" visible in schema "SCHEMA_BACKGROUND"\n${BACKGROUND_RETRY}\n`,
    );
    await client.close();
  });

  it("names that binding even when the catalog listing itself fails", async () => {
    const stderr = captureStderr();
    const pool = new ConnectionPool(
      new FakeHanaDriver(() => ({ error: new QueryError("insufficient privilege", { databaseCode: 258 }) })),
      sampleConnectionConfig(),
    );
    const client = new HanaClient(pool, MULTI_BINDING_INFO, "DB_USER");

    await printEmptyColumnsHint(client, "SCHEMA_BACKGROUND", "JOBS");

    expect(stderr.text()).toBe(
      `cf-hana: no table, view or synonym "JOBS" visible in schema "SCHEMA_BACKGROUND"\n${BACKGROUND_RETRY}\n`,
    );
    await client.close();
  });

  it("quotes a name the shell would split, and selects an unnamed binding by index", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();

    await printEmptyTablesHint(client, "SCHEMA_AUDIT");
    await printEmptyTablesHint(client, "SCHEMA_UNNAMED");

    expect(stderr.text()).toContain(
      "cf-hana: binding audit log on this app uses schema SCHEMA_AUDIT; retry with --binding 'audit log'\n",
    );
    expect(stderr.text()).toContain(
      "cf-hana: binding #3 on this app uses schema SCHEMA_UNNAMED; retry with --binding-index 3\n",
    );
    await client.close();
  });

  it("adds nothing for a schema no other binding uses", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();

    await printEmptyTablesHint(client, "ARCHIVE");
    await printEmptyTablesHint(client, "APP_SCHEMA");

    expect(stderr.text()).toBe(
      'cf-hana: no tables visible in schema "ARCHIVE"\ncf-hana: no tables visible in schema "APP_SCHEMA"\n',
    );
    await client.close();
  });

  it("does not send the HDI user to another binding that shares its schema", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient({
      ...MULTI_BINDING_INFO,
      role: "hdi",
      availableBindings: [
        ...(MULTI_BINDING_INFO.availableBindings ?? []),
        { index: 4, name: "hana-ai-reader", schema: "APP_SCHEMA" },
      ],
    });

    await printEmptyTablesHint(client, "APP_SCHEMA");

    expect(stderr.text()).toContain("leave out --role hdi to list them as the runtime user");
    expect(stderr.text()).not.toContain("retry with");
    await client.close();
  });
});

describe("printEmptyColumnsHint", () => {
  it("suggests nearby tables and views in the same schema", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyColumnsHint(client, "APP_SCHEMA", "orders");

    expect(stderr.text()).toBe(
      'cf-hana: no table, view or synonym "orders" visible in schema "APP_SCHEMA"\n' +
        "Did you mean:\n  APP_SCHEMA.ORDERS (TABLE)\n  APP_SCHEMA.ORDERS_VIEW (VIEW)\n",
    );
    await client.close();
  });

  it("points at the differently-cased schema when the schema has no objects at all", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyColumnsHint(client, "app_schema", "ORDERS");

    expect(stderr.text()).toBe(
      'cf-hana: no table, view or synonym "ORDERS" visible in schema "app_schema"; ' +
        'schema names are case-sensitive - did you mean "APP_SCHEMA"?\n',
    );
    await client.close();
  });

  it("prints only the note when the catalog listing itself fails", async () => {
    const stderr = captureStderr();
    const client = clientWith(() => ({ error: new QueryError("insufficient privilege", { databaseCode: 258 }) }));

    await printEmptyColumnsHint(client, "APP_SCHEMA", "orders");

    expect(stderr.text()).toBe('cf-hana: no table, view or synonym "orders" visible in schema "APP_SCHEMA"\n');
    await client.close();
  });

  it("suggests a synonym close to the name", async () => {
    const stderr = captureStderr();
    // Mirrors HANA: only a catalog read of SYS.SYNONYMS sees the synonym.
    const client = clientWith((sql) =>
      sql.includes("SYS.SYNONYMS")
        ? { rows: [{ SCHEMA_NAME: "APP_SCHEMA", OBJECT_NAME: "TEMPLATE_USER", OBJECT_TYPE: "SYNONYM" }] }
        : {},
    );

    await printEmptyColumnsHint(client, "APP_SCHEMA", "TEMPLATE_USERS");

    expect(stderr.text()).toBe(
      'cf-hana: no table, view or synonym "TEMPLATE_USERS" visible in schema "APP_SCHEMA"\n' +
        "Did you mean:\n  APP_SCHEMA.TEMPLATE_USER (SYNONYM)\n",
    );
    await client.close();
  });
});

describe("schema names that match once trimmed", () => {
  it.each([
    [" APP_SCHEMA ", 'spaces count in schema names - did you mean "APP_SCHEMA"?'],
    ["APP_SCHEMA ", 'spaces count in schema names - did you mean "APP_SCHEMA"?'],
    [" app_schema ", 'schema names are case-sensitive and spaces count - did you mean "APP_SCHEMA"?'],
  ])("points an empty table listing of %j at the schema that exists", async (schema, hint) => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyTablesHint(client, schema);

    expect(stderr.text()).toBe(`cf-hana: no tables visible in schema "${schema}"; ${hint}\n`);
    await client.close();
  });

  it("points an empty column listing in a padded schema at the schema that exists", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyColumnsHint(client, " APP_SCHEMA ", "ORDERS");

    expect(stderr.text()).toBe(
      'cf-hana: no table, view or synonym "ORDERS" visible in schema " APP_SCHEMA "; ' +
        'spaces count in schema names - did you mean "APP_SCHEMA"?\n',
    );
    await client.close();
  });
});

describe("printColumnsListingHint", () => {
  const TARGET = { schema: "SCHEMA_BACKGROUND", name: "TEMPLATE_USER", type: "TABLE" };
  const COLUMN = { name: "ID", dataType: "NVARCHAR", length: 36, scale: undefined, nullable: false, position: 1 };
  const MULTI_BINDING_INFO: HanaClientInfo = {
    ...CLIENT_INFO,
    bindingName: "hana-ai",
    bindingIndex: 0,
    availableBindings: [
      { index: 0, name: "hana-ai", schema: "APP_SCHEMA" },
      { index: 1, name: "hana-background", schema: "SCHEMA_BACKGROUND" },
    ],
  };

  function multiBindingClient(): HanaClient {
    const pool = new ConnectionPool(new FakeHanaDriver(catalogResponder), sampleConnectionConfig());
    return new HanaClient(pool, MULTI_BINDING_INFO, "DB_USER");
  }

  it("says which object the columns of a synonym belong to", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();

    await printColumnsListingHint(client, "APP_SCHEMA", "TEMPLATE_USER", { columns: [COLUMN], synonymFor: TARGET });

    expect(stderr.text()).toBe(
      'cf-hana: "TEMPLATE_USER" in schema "APP_SCHEMA" is a synonym; ' +
        "listing the columns of SCHEMA_BACKGROUND.TEMPLATE_USER (TABLE)\n",
    );
    await client.close();
  });

  it("says so when the object a synonym stands for shows no columns, naming the binding of its schema", async () => {
    const stderr = captureStderr();
    const client = multiBindingClient();

    await printColumnsListingHint(client, "APP_SCHEMA", "TEMPLATE_USER", { columns: [], synonymFor: TARGET });

    expect(stderr.text()).toBe(
      'cf-hana: "TEMPLATE_USER" in schema "APP_SCHEMA" is a synonym for ' +
        "SCHEMA_BACKGROUND.TEMPLATE_USER (TABLE), but none of its columns are visible\n" +
        "cf-hana: binding hana-background on this app uses schema SCHEMA_BACKGROUND; " +
        "retry with --binding hana-background\n",
    );
    expect(stderr.text()).not.toContain("Did you mean");
    await client.close();
  });

  it("leaves out an object type HANA did not report", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printColumnsListingHint(client, "APP_SCHEMA", "TEMPLATE_USER", {
      columns: [COLUMN],
      synonymFor: { ...TARGET, type: "" },
    });

    expect(stderr.text()).toBe(
      'cf-hana: "TEMPLATE_USER" in schema "APP_SCHEMA" is a synonym; ' +
        "listing the columns of SCHEMA_BACKGROUND.TEMPLATE_USER\n",
    );
    await client.close();
  });

  it("adds nothing to a listing of a table's own columns", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printColumnsListingHint(client, "APP_SCHEMA", "ORDERS", { columns: [COLUMN] });

    expect(stderr.text()).toBe("");
    await client.close();
  });

  it("gives the empty-listing hint when the name is neither a table, a view nor a synonym", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printColumnsListingHint(client, "APP_SCHEMA", "orders", { columns: [] });

    expect(stderr.text()).toBe(
      'cf-hana: no table, view or synonym "orders" visible in schema "APP_SCHEMA"\n' +
        "Did you mean:\n  APP_SCHEMA.ORDERS (TABLE)\n  APP_SCHEMA.ORDERS_VIEW (VIEW)\n",
    );
    await client.close();
  });
});

describe("enrichAndRethrowCountError", () => {
  const notFound = (schema: string, table: string): QueryError =>
    new QueryError(
      `invalid table name:  Could not find table/view ${table} in schema ${schema}: line 1 col 52 (at pos 51)`,
      { databaseCode: 259, sqlState: "HY000" },
    );

  function countClient(): { readonly client: HanaClient; readonly driver: FakeHanaDriver } {
    const driver = new FakeHanaDriver((sql, params) => {
      if (sql.includes("SYS.SCHEMAS")) {
        return { rows: [{ SCHEMA_NAME: "APP_SCHEMA" }, { SCHEMA_NAME: "SCHEMA_OTHER" }] };
      }
      if (!(sql.includes("SYS.TABLES") && sql.includes("SYS.VIEWS"))) {
        return {};
      }
      const objects: Readonly<Record<string, readonly string[]>> = {
        APP_SCHEMA: ["OUTBOX_MESSAGES", "TARGETS"],
        SCHEMA_OTHER: ["JOBS"],
      };
      const schema = String(params[0]);
      return {
        rows: (objects[schema] ?? []).map((name) => ({ SCHEMA_NAME: schema, OBJECT_NAME: name, OBJECT_TYPE: "TABLE" })),
      };
    });
    const pool = new ConnectionPool(driver, sampleConnectionConfig());
    return { client: new HanaClient(pool, CLIENT_INFO, "DB_USER"), driver };
  }

  it("suggests the close names HANA could not find for count", async () => {
    const stderr = captureStderr();
    const { client } = countClient();
    const error = notFound("APP_SCHEMA", "OUTBOX_MESSAGE");

    await expect(enrichAndRethrowCountError(error, client, "APP_SCHEMA", "OUTBOX_MESSAGE", true)).rejects.toBe(error);

    expect(stderr.text()).toBe("Did you mean:\n  APP_SCHEMA.OUTBOX_MESSAGES (TABLE)\n");
    await client.close();
  });

  it("reads the schema count looked in, even when it is not the binding's", async () => {
    const stderr = captureStderr();
    const { client, driver } = countClient();
    const error = notFound("SCHEMA_OTHER", "JOB");

    await expect(enrichAndRethrowCountError(error, client, "SCHEMA_OTHER", "JOB", false)).rejects.toBe(error);

    expect(stderr.text()).toBe("Did you mean:\n  SCHEMA_OTHER.JOBS (TABLE)\n");
    const listing = driver.connections.flatMap((connection) => connection.execCalls).find((call) => call.sql.includes("SYS.VIEWS"));
    expect(listing?.params[0]).toBe("SCHEMA_OTHER");
    await client.close();
  });

  it("points at the schema that exists when the one given shows nothing", async () => {
    const stderr = captureStderr();
    const { client } = countClient();
    const error = notFound("app_schema", "OUTBOX_MESSAGES");

    await expect(enrichAndRethrowCountError(error, client, "app_schema", "OUTBOX_MESSAGES", true)).rejects.toBe(error);

    expect(stderr.text()).toBe(
      'cf-hana: no tables, views or synonyms visible in schema "app_schema"; ' +
        'schema names are case-sensitive - did you mean "APP_SCHEMA"?\n',
    );
    await client.close();
  });

  it("gives the privilege hint for the schema count read", async () => {
    const stderr = captureStderr();
    const { client } = countClient();
    const error = new QueryError("insufficient privilege: not authorized", { databaseCode: 258 });

    await expect(enrichAndRethrowCountError(error, client, "SCHEMA_OTHER", "JOBS", true)).rejects.toBe(error);

    expect(stderr.text()).toContain("cf-hana: insufficient privilege for schema SCHEMA_OTHER as database user DB_USER");
    expect(stderr.text()).not.toContain("Did you mean");
    await client.close();
  });

  it("adds nothing to any other failure", async () => {
    const stderr = captureStderr();
    const { client } = countClient();
    const error = new QueryError("fake unrelated failure", { databaseCode: 999 });

    await expect(enrichAndRethrowCountError(error, client, "APP_SCHEMA", "OUTBOX_MESSAGES", true)).rejects.toBe(error);

    expect(stderr.text()).toBe("");
    await client.close();
  });
});
