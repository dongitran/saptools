// cspell:words SECONDDATE
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DriverConnectParams, DriverConnection } from "../../src/driver/types.js";

import { sampleConnectionConfig } from "./fixtures/samples.js";

interface MockColumnMetadata {
  readonly columnName: string;
  readonly columnDisplayName?: string;
  readonly dataType: number;
  readonly length: number;
  readonly fraction: number;
}

interface MockStatement {
  readonly functionCode: number;
  readonly resultSetMetadata: readonly MockColumnMetadata[];
  exec(
    values: readonly unknown[],
    callback: (error: Error | null, result: unknown) => void,
  ): void;
  drop(callback?: (error?: Error | null) => void): void;
}

interface MockClient {
  readyState: string;
  connect(callback: (error: Error | null) => void): MockClient;
  prepare(sql: string, callback: (error: Error | null, statement: MockStatement) => void): MockClient;
  exec(sql: string, callback: (error: Error | null, result: unknown) => void): MockClient;
  setAutoCommit(autoCommit: boolean): void;
  commit(callback: (error: Error | null) => void): void;
  rollback(callback: (error: Error | null) => void): void;
  disconnect(callback: (error: Error | null) => void): MockClient;
  close(): void;
}

interface HdbMockState {
  readonly clients: MockClient[];
  dropError: Error | undefined;
  schemaError: Error | undefined;
  closeCount: number;
  disconnectCount: number;
  autoCommit: boolean;
  createClientOptions?: Record<string, unknown>;
  resultSetMetadata?: readonly MockColumnMetadata[];
  rows?: readonly Record<string, unknown>[];
}

const connectParams: DriverConnectParams = {
  host: "hana.example.internal",
  port: 443,
  user: "DB_USER",
  password: "db-password",
  schema: "APP_SCHEMA",
  certificate: "test-certificate",
  connectTimeoutMs: 30_000,
};

function createMockClient(state: HdbMockState): MockClient {
  const statement: MockStatement = {
    functionCode: 0,
    resultSetMetadata: state.resultSetMetadata ?? [
      { columnName: "ID", dataType: 3, length: 10, fraction: 0 },
    ],
    exec: (_values, callback): void => {
      callback(null, state.rows ?? [{ ID: 1 }]);
    },
    drop: (): void => {
      if (state.dropError !== undefined) {
        throw state.dropError;
      }
    },
  };

  const client: MockClient = {
    readyState: "new",
    connect(callback): MockClient {
      client.readyState = "connected";
      callback(null);
      return client;
    },
    prepare(_sql, callback): MockClient {
      callback(null, statement);
      return client;
    },
    exec(sql, callback): MockClient {
      if (sql.startsWith("SET SCHEMA") && state.schemaError !== undefined) {
        callback(state.schemaError, []);
        return client;
      }
      callback(null, []);
      return client;
    },
    setAutoCommit(autoCommit): void {
      state.autoCommit = autoCommit;
    },
    commit: (callback): void => {
      callback(null);
    },
    rollback: (callback): void => {
      callback(null);
    },
    disconnect(callback): MockClient {
      state.disconnectCount += 1;
      client.readyState = "disconnected";
      callback(null);
      return client;
    },
    close(): void {
      state.closeCount += 1;
      client.readyState = "closed";
    },
  };
  return client;
}

function mockHdbLibrary(state: HdbMockState): void {
  vi.resetModules();
  vi.doMock("hdb", () => ({
    createClient: (options: Record<string, unknown>): MockClient => {
      state.createClientOptions = options;
      const client = createMockClient(state);
      state.clients.push(client);
      return client;
    },
  }));
}

async function openMockConnection(
  state: HdbMockState,
  params: DriverConnectParams = connectParams,
): Promise<DriverConnection> {
  mockHdbLibrary(state);
  const { createHdbDriver } = await import("../../src/driver/hdb.js");
  return await createHdbDriver().connect(params);
}

function mockState(overrides: Partial<HdbMockState> = {}): HdbMockState {
  return {
    clients: [],
    dropError: undefined,
    schemaError: undefined,
    closeCount: 0,
    disconnectCount: 0,
    autoCommit: true,
    ...overrides,
  };
}

// Shapes observed from a HANA Cloud 4.00 server at the data format version hdb
// negotiates: BOOLEAN travels as TINYINT (type code 1) with length 5 for
// columns/functions and 1 for literals, while a genuine TINYINT reports 3.
const BOOLEAN_AND_TINYINT_METADATA: readonly MockColumnMetadata[] = [
  { columnName: "IS_ACTIVE", columnDisplayName: "IS_ACTIVE", dataType: 1, length: 5, fraction: 0 },
  { columnName: "LITERAL_FLAG", columnDisplayName: "LITERAL_FLAG", dataType: 1, length: 1, fraction: 0 },
  { columnName: "PRIORITY", columnDisplayName: "PRIORITY", dataType: 1, length: 3, fraction: 0 },
];

afterEach(() => {
  vi.doUnmock("hdb");
  vi.resetModules();
});

describe("hdb driver", () => {
  it("preserves a successful query result when statement cleanup fails", async () => {
    const state: HdbMockState = {
      clients: [],
      dropError: new Error("drop failed"),
      schemaError: undefined,
      closeCount: 0,
      disconnectCount: 0,
      autoCommit: true,
    };
    const connection = await openMockConnection(state);

    await expect(connection.exec("SELECT ID FROM T", [])).resolves.toMatchObject({
      rows: [{ ID: 1 }],
    });
  });

  it("closes an opened client when schema setup fails", async () => {
    const state: HdbMockState = {
      clients: [],
      dropError: undefined,
      schemaError: Object.assign(new Error("schema failed"), { code: 260 }),
      closeCount: 0,
      disconnectCount: 0,
      autoCommit: true,
    };

    const failure = openMockConnection(state);
    await expect(failure).rejects.toThrow("schema failed");
    await expect(failure).rejects.toMatchObject({ databaseCode: 260 });
    expect(state.disconnectCount).toBe(1);
    expect(state.closeCount).toBe(1);
  });

  it("does not pass a servername to createClient on the direct path", async () => {
    const state: HdbMockState = {
      clients: [],
      dropError: undefined,
      schemaError: undefined,
      closeCount: 0,
      disconnectCount: 0,
      autoCommit: true,
    };
    await openMockConnection(state);

    expect(state.createClientOptions).toMatchObject({
      host: connectParams.host,
      useTLS: true,
    });
    expect(state.createClientOptions).not.toHaveProperty("servername");
  });

  it("passes an explicit servername to createClient for a tunneled connection", async () => {
    const state: HdbMockState = {
      clients: [],
      dropError: undefined,
      schemaError: undefined,
      closeCount: 0,
      disconnectCount: 0,
      autoCommit: true,
    };
    await openMockConnection(state, {
      ...connectParams,
      host: "127.0.0.1",
      port: 39999,
      servername: connectParams.host,
    });

    expect(state.createClientOptions).toMatchObject({
      host: "127.0.0.1",
      port: 39999,
      servername: connectParams.host,
    });
  });

  it("disables cloud redirect unconditionally on the direct path", async () => {
    const state: HdbMockState = {
      clients: [],
      dropError: undefined,
      schemaError: undefined,
      closeCount: 0,
      disconnectCount: 0,
      autoCommit: true,
    };
    await openMockConnection(state);

    expect(state.createClientOptions).toMatchObject({ disableCloudRedirect: true });
  });

  it("disables cloud redirect unconditionally on the tunneled path", async () => {
    const state: HdbMockState = {
      clients: [],
      dropError: undefined,
      schemaError: undefined,
      closeCount: 0,
      disconnectCount: 0,
      autoCommit: true,
    };
    await openMockConnection(state, {
      ...connectParams,
      host: "127.0.0.1",
      port: 39999,
      servername: connectParams.host,
    });

    expect(state.createClientOptions).toMatchObject({ disableCloudRedirect: true });
  });

  it("reports TINYINT-encoded BOOLEAN columns as BOOLEAN and keeps a real TINYINT as TINYINT", async () => {
    const state = mockState({
      resultSetMetadata: BOOLEAN_AND_TINYINT_METADATA,
      rows: [{ IS_ACTIVE: 1, LITERAL_FLAG: 0, PRIORITY: 1 }],
    });
    const connection = await openMockConnection(state);

    const result = await connection.exec("SELECT IS_ACTIVE, FALSE AS LITERAL_FLAG, PRIORITY FROM T", []);

    expect(result.columns).toEqual([
      { name: "IS_ACTIVE", typeName: "BOOLEAN" },
      { name: "LITERAL_FLAG", typeName: "BOOLEAN" },
      { name: "PRIORITY", typeName: "TINYINT" },
    ]);
  });

  it("returns true/false for BOOLEAN columns and numbers for TINYINT columns through a Connection", async () => {
    const state = mockState({
      resultSetMetadata: BOOLEAN_AND_TINYINT_METADATA,
      rows: [
        { IS_ACTIVE: 1, LITERAL_FLAG: 0, PRIORITY: 1 },
        { IS_ACTIVE: null, LITERAL_FLAG: 1, PRIORITY: 0 },
      ],
    });
    mockHdbLibrary(state);
    const { createHdbDriver } = await import("../../src/driver/hdb.js");
    const { Connection } = await import("../../src/connection.js");
    const connection = await Connection.open(createHdbDriver(), sampleConnectionConfig());

    const result = await connection.query("SELECT IS_ACTIVE, FALSE AS LITERAL_FLAG, PRIORITY FROM T");

    expect(result.rows).toEqual([
      { IS_ACTIVE: true, LITERAL_FLAG: false, PRIORITY: 1 },
      { IS_ACTIVE: null, LITERAL_FLAG: true, PRIORITY: 0 },
    ]);
  });

  it("reports the second-precision date type (code 62) as SECONDDATE, not DECIMAL", async () => {
    const state = mockState({
      resultSetMetadata: [{ columnName: "CREATED", dataType: 62, length: 19, fraction: 0 }],
      rows: [{ CREATED: "2026-01-02T03:04:05" }],
    });
    const connection = await openMockConnection(state);

    const result = await connection.exec("SELECT CREATED FROM T", []);

    expect(result.columns).toEqual([{ name: "CREATED", typeName: "SECONDDATE" }]);
  });
});
