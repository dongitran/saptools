import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connect, query, withConnection } from "../../src/api.js";
import * as cf from "../../src/cf.js";
import type { CurrentCfTarget } from "../../src/cf.js";
import { DestructiveStatementError, ReadOnlyViolationError } from "../../src/errors.js";
import type { ConnectOptions, PoolOptions, QueryOptions } from "../../src/types.js";

/** Options as an untyped JavaScript caller can pass them: `name` set to any value. */
function optionsWith(name: string, value: unknown): ConnectOptions & QueryOptions {
  const options: ConnectOptions & QueryOptions = {};
  Reflect.set(options, name, value);
  return options;
}

function poolWith(name: string, value: unknown): PoolOptions {
  const options: PoolOptions = {};
  Reflect.set(options, name, value);
  return options;
}

const sampleTarget: CurrentCfTarget = {
  apiEndpoint: "https://api.cf.eu10.hana.ondemand.com",
  orgName: "example-org",
  spaceName: "space-demo",
  regionKey: "eu10",
};

let tempHome: string;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "cf-hana-api-"));
  vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
  vi.spyOn(cf, "cfEnvDirect").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:{"application_name":"app-demo","cf_api":"https://api.cf.eu10.hana.ondemand.com","organization_name":"example-org","space_name":"space-demo"}`);
  vi.stubEnv("HOME", tempHome);
  vi.stubEnv("USERPROFILE", tempHome);
  vi.stubEnv("CF_HANA_DRIVER", "fake");
});

afterEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  await rm(tempHome, { recursive: true, force: true });
});

describe("api", () => {
  it("connect() opens a reusable client", async () => {
    const client = await connect("app-demo");
    expect(client.info.appName).toBe("app-demo");
    await client.close();
  });

  it("query() runs a one-shot query and closes the client", async () => {
    const result = await query("app-demo", "SELECT 1 FROM DUMMY");
    expect(result.rows).toEqual([{ "1": 1 }]);
  });

  it("withConnection() runs work and closes the client afterwards", async () => {
    const schema = await withConnection("app-demo", (client) =>
      Promise.resolve(client.info.schema),
    );
    expect(schema).toBe("APP_SCHEMA");
  });
});

describe("query() refuses before any Cloud Foundry lookup or HANA login", () => {
  function expectNoCfLookup(): void {
    expect(cf.readCurrentCfTarget).not.toHaveBeenCalled();
    expect(cf.cfEnvDirect).not.toHaveBeenCalled();
  }

  it("refuses a write under read-only", async () => {
    await expect(query("app-demo", "DELETE FROM T WHERE ID = 1", [], { readOnly: true })).rejects.toBeInstanceOf(
      ReadOnlyViolationError,
    );
    expectNoCfLookup();
  });

  it("refuses a destructive statement that is not allowed, and runs it once it is", async () => {
    await expect(query("app-demo", "DELETE FROM T")).rejects.toBeInstanceOf(DestructiveStatementError);
    expectNoCfLookup();
    await expect(query("app-demo", "DELETE FROM T", [], { allowDestructive: true })).resolves.toMatchObject({
      statement: "dml",
    });
  });

  it("refuses a parameter-count mismatch", async () => {
    await expect(query("app-demo", "SELECT * FROM T WHERE ID = ?")).rejects.toThrow(
      "SQL expects 1 bound parameter(s) but received 0 value(s)",
    );
    expectNoCfLookup();
  });

  it("reports a read-only refusal ahead of the parameter count", async () => {
    await expect(query("app-demo", "DELETE FROM T WHERE ID = ?", [], { readOnly: true })).rejects.toBeInstanceOf(
      ReadOnlyViolationError,
    );
    expectNoCfLookup();
  });
});

describe("connect() checks its arguments before any Cloud Foundry lookup", () => {
  function expectNoCfLookup(): void {
    expect(cf.readCurrentCfTarget).not.toHaveBeenCalled();
    expect(cf.cfEnvDirect).not.toHaveBeenCalled();
  }

  const WHOLE_TIMEOUT = "must be a whole number from 1 to 2147483647";

  it.each([
    ["role", optionsWith("role", "admin"), 'role must be "runtime" or "hdi"; received "admin"'],
    ["autoLimit", optionsWith("autoLimit", 0), "autoLimit must be a whole number from 1 to 9007199254740990; received 0"],
    ["autoLimit true", optionsWith("autoLimit", true), "autoLimit must be a whole number from 1 to 9007199254740990; received true"],
    ["queryTimeoutMs 0", optionsWith("queryTimeoutMs", 0), `queryTimeoutMs ${WHOLE_TIMEOUT}; received 0`],
    ["queryTimeoutMs -5", optionsWith("queryTimeoutMs", -5), `queryTimeoutMs ${WHOLE_TIMEOUT}; received -5`],
    ["queryTimeoutMs NaN", optionsWith("queryTimeoutMs", Number.NaN), `queryTimeoutMs ${WHOLE_TIMEOUT}; received NaN`],
    ["queryTimeoutMs 2**31", optionsWith("queryTimeoutMs", 2 ** 31), `queryTimeoutMs ${WHOLE_TIMEOUT}; received 2147483648`],
    ["queryTimeoutMs Infinity", optionsWith("queryTimeoutMs", Infinity), `queryTimeoutMs ${WHOLE_TIMEOUT}; received Infinity`],
    ["queryTimeoutMs text", optionsWith("queryTimeoutMs", "5000"), `queryTimeoutMs ${WHOLE_TIMEOUT}; received "5000"`],
    ["connectTimeoutMs 0", optionsWith("connectTimeoutMs", 0), `connectTimeoutMs ${WHOLE_TIMEOUT}; received 0`],
    ["connectTimeoutMs 1.5", optionsWith("connectTimeoutMs", 1.5), `connectTimeoutMs ${WHOLE_TIMEOUT}; received 1.5`],
    ["connectTimeoutMs Infinity", optionsWith("connectTimeoutMs", Infinity), `connectTimeoutMs ${WHOLE_TIMEOUT}; received Infinity`],
    ["pool.max NaN", optionsWith("pool", poolWith("max", Number.NaN)), "pool.max must be a positive whole number; received NaN"],
    ["pool.max 1.5", optionsWith("pool", poolWith("max", 1.5)), "pool.max must be a positive whole number; received 1.5"],
    ["pool.max 0", optionsWith("pool", poolWith("max", 0)), "pool.max must be a positive whole number; received 0"],
    [
      "pool.idleTimeoutMs",
      optionsWith("pool", poolWith("idleTimeoutMs", -1)),
      "pool.idleTimeoutMs must be zero or a positive whole number; received -1",
    ],
    [
      "pool.acquireTimeoutMs",
      optionsWith("pool", poolWith("acquireTimeoutMs", 0)),
      `pool.acquireTimeoutMs ${WHOLE_TIMEOUT}; received 0`,
    ],
    ["pool true", optionsWith("pool", true), "pool must be false or an object of pool options; received true"],
    ["readOnly", optionsWith("readOnly", "yes"), 'readOnly must be true or false; received "yes"'],
    ["allowDestructive", optionsWith("allowDestructive", "false"), 'allowDestructive must be true or false; received "false"'],
    ["tunnel", optionsWith("tunnel", 1), "tunnel must be true or false; received 1"],
    ["refreshTunnel", optionsWith("refreshTunnel", "no"), 'refreshTunnel must be true or false; received "no"'],
    ["refresh", optionsWith("refresh", null), "refresh must be true or false; received null"],
    ["bindingName", optionsWith("bindingName", 5), "bindingName must be a string; received 5"],
    ["bindingIndex -1", optionsWith("bindingIndex", -1), "bindingIndex must be zero or a positive whole number; received -1"],
    ["bindingIndex text", optionsWith("bindingIndex", "0"), 'bindingIndex must be zero or a positive whole number; received "0"'],
    ["onTunnelStatus", optionsWith("onTunnelStatus", "stderr"), 'onTunnelStatus must be a function; received "stderr"'],
  ])("refuses an invalid %s as CONFIG", async (_name, options, message) => {
    await expect(connect("app-demo", options)).rejects.toMatchObject({ code: "CONFIG", message });
    expectNoCfLookup();
  });

  it("names the type, never the value, of a non-string SAP email or password", async () => {
    await expect(connect("app-demo", optionsWith("password", 123_456))).rejects.toMatchObject({
      code: "CONFIG",
      message: "password must be a string; received a number",
    });
    await expect(connect("app-demo", optionsWith("email", { user: "someone" }))).rejects.toMatchObject({
      code: "CONFIG",
      message: "email must be a string; received an object",
    });
    expectNoCfLookup();
  });

  // JSON.parse yields values with no static type, the way untyped JavaScript passes them.
  it.each([
    ["a number", "42", "received 42"],
    ["null", "null", "received null"],
    ["an object", '{"app":"app-demo"}', "received an object"],
  ])("refuses %s as the selector as CONFIG", async (_name, selectorJson, received) => {
    await expect(connect(JSON.parse(selectorJson))).rejects.toMatchObject({
      code: "CONFIG",
      message: `App selector must be a string: region/org/space/app or a bare app name; ${received}`,
    });
    expectNoCfLookup();
  });

  it("refuses a missing selector as CONFIG", async () => {
    // Untyped JavaScript can call connect() with no arguments at all.
    await expect(Reflect.apply(connect, undefined, [])).rejects.toMatchObject({
      code: "CONFIG",
      message: "App selector must be a string: region/org/space/app or a bare app name; received undefined",
    });
    expectNoCfLookup();
  });

  it.each([
    ["a string", '"readOnly"', 'Connect options must be an object; received "readOnly"'],
    ["a number", "5000", "Connect options must be an object; received 5000"],
    ["an array", "[]", "Connect options must be an object; received an array"],
  ])("refuses %s as the options object as CONFIG", async (_name, optionsJson, message) => {
    await expect(connect("app-demo", JSON.parse(optionsJson))).rejects.toMatchObject({
      code: "CONFIG",
      message,
    });
    expectNoCfLookup();
  });

  it("treats null options as no options", async () => {
    const client = await connect("app-demo", JSON.parse("null"));
    try {
      expect(client.info.role).toBe("runtime");
    } finally {
      await client.close();
    }
  });

  it("accepts the largest timeouts a timer can hold, and an explicit acquire timeout", async () => {
    const client = await connect("app-demo", {
      queryTimeoutMs: 2_147_483_647,
      connectTimeoutMs: 1,
      pool: { max: 2, idleTimeoutMs: 0, acquireTimeoutMs: 2_147_483_647 },
    });
    try {
      await expect(client.query("SELECT 1 FROM DUMMY")).resolves.toMatchObject({ statement: "select" });
    } finally {
      await client.close();
    }
  });
});

describe("query() checks its options before any Cloud Foundry lookup", () => {
  function expectNoCfLookup(): void {
    expect(cf.readCurrentCfTarget).not.toHaveBeenCalled();
    expect(cf.cfEnvDirect).not.toHaveBeenCalled();
  }

  it.each([0, -5, Number.NaN, 2 ** 31, Infinity])("refuses the statement timeout %d as CONFIG", async (timeoutMs) => {
    await expect(query("app-demo", "SELECT 1 FROM DUMMY", [], { timeoutMs })).rejects.toMatchObject({
      code: "CONFIG",
      message: `timeoutMs must be a whole number from 1 to 2147483647; received ${String(timeoutMs)}`,
    });
    expectNoCfLookup();
  });

  it("refuses a connect option there too", async () => {
    await expect(query("app-demo", "SELECT 1 FROM DUMMY", [], optionsWith("role", "admin"))).rejects.toMatchObject({
      code: "CONFIG",
      message: 'role must be "runtime" or "hdi"; received "admin"',
    });
    expectNoCfLookup();
  });

  it("treats null options as no options", async () => {
    const result = await query("app-demo", "SELECT 1 FROM DUMMY", [], JSON.parse("null"));
    expect(result.rows).toEqual([{ "1": 1 }]);
  });

  it("refuses a non-string selector before the statement checks", async () => {
    await expect(query(JSON.parse("7"), "DELETE FROM T")).rejects.toMatchObject({
      code: "CONFIG",
      message: "App selector must be a string: region/org/space/app or a bare app name; received 7",
    });
    expectNoCfLookup();
  });
});
