import { afterEach, describe, expect, it, vi } from "vitest";

import { enrichAndRethrowQueryError, renamedColumnsNote } from "../../src/cli-query-hints.js";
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
});
