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
