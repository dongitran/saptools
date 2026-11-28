import { afterEach, describe, expect, it, vi } from "vitest";

import { printEmptyColumnsHint, printEmptyTablesHint } from "../../src/cli-catalog-hints.js";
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

describe("printEmptyColumnsHint", () => {
  it("suggests nearby tables and views in the same schema", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyColumnsHint(client, "APP_SCHEMA", "orders");

    expect(stderr.text()).toBe(
      'cf-hana: no table or view "orders" visible in schema "APP_SCHEMA"\n' +
        "Did you mean:\n  APP_SCHEMA.ORDERS (TABLE)\n  APP_SCHEMA.ORDERS_VIEW (VIEW)\n",
    );
    await client.close();
  });

  it("points at the differently-cased schema when the schema has no objects at all", async () => {
    const stderr = captureStderr();
    const client = clientWith();

    await printEmptyColumnsHint(client, "app_schema", "ORDERS");

    expect(stderr.text()).toBe(
      'cf-hana: no table or view "ORDERS" visible in schema "app_schema"; ' +
        'schema names are case-sensitive - did you mean "APP_SCHEMA"?\n',
    );
    await client.close();
  });

  it("prints only the note when the catalog listing itself fails", async () => {
    const stderr = captureStderr();
    const client = clientWith(() => ({ error: new QueryError("insufficient privilege", { databaseCode: 258 }) }));

    await printEmptyColumnsHint(client, "APP_SCHEMA", "orders");

    expect(stderr.text()).toBe('cf-hana: no table or view "orders" visible in schema "APP_SCHEMA"\n');
    await client.close();
  });
});
