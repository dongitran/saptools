// cspell:words SECONDDATE CESU EHDBCLOSE
import { inspect } from "node:util";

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

interface MockParameterMetadata {
  readonly dataType: number;
  readonly ioType: number;
}

interface MockExecOptions {
  readonly rowsAsArray?: boolean;
}

interface MockStatement {
  readonly functionCode: number;
  readonly resultSetMetadata: readonly MockColumnMetadata[];
  readonly parameterMetadata: readonly MockParameterMetadata[];
  exec(
    values: readonly unknown[],
    options: MockExecOptions,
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
  destroy(error?: Error): void;
  on(event: string, listener: (...args: unknown[]) => void): MockClient;
  emit(event: string, ...args: unknown[]): void;
}

/** The driver as a JavaScript caller sees it: nothing holds the values to `SqlParam`. */
interface UntypedConnection {
  exec(sql: string, params: readonly unknown[]): Promise<unknown>;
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
  parameterMetadata?: readonly MockParameterMetadata[];
  rows?: readonly Record<string, unknown>[];
  arrayRows?: readonly (readonly unknown[])[];
  execCalls: { readonly values: readonly unknown[]; readonly options: MockExecOptions }[];
  /** Leave statements running forever, as hdb does when its socket closes mid-reply. */
  execHangs?: boolean;
  /** Hold the login back until the test finishes it through `pendingConnect`. */
  connectDelayed?: boolean;
  pendingConnect?: (error: Error | null) => void;
  destroyCount?: number;
  /** The error each `destroy` call passed, `undefined` for a call without one. */
  destroyErrors?: (Error | undefined)[];
  /** Fail every statement through hdb's callback with this error. */
  execError?: Error;
  /** Throw this from `statement.exec` itself, as hdb can before it sends anything. */
  execThrows?: Error;
  /** Fail every prepare through hdb's callback with this error, before the statement exists. */
  prepareError?: Error;
  /** Leave SET SCHEMA unanswered, as a server that stalls right after login does. */
  schemaHangs?: boolean;
  pendingSchema?: (error: Error | null) => void;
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

// hdb returns each row as an array in result-set column order when asked
// for `rowsAsArray`, and as an object keyed by display name otherwise.
function mockResultRows(state: HdbMockState, metadata: readonly MockColumnMetadata[], options: MockExecOptions): unknown {
  const objectRows = state.rows ?? [{ ID: 1 }];
  if (options.rowsAsArray !== true) {
    return objectRows;
  }
  return state.arrayRows ?? objectRows.map((row) =>
    metadata.map((column) => row[column.columnDisplayName ?? column.columnName]),
  );
}

function createMockClient(state: HdbMockState): MockClient {
  const resultSetMetadata = state.resultSetMetadata ?? [
    { columnName: "ID", dataType: 3, length: 10, fraction: 0 },
  ];
  const statement: MockStatement = {
    functionCode: 0,
    resultSetMetadata,
    parameterMetadata: state.parameterMetadata ?? [],
    exec: (values, options, callback): void => {
      state.execCalls.push({ values, options });
      if (state.execThrows !== undefined) {
        throw state.execThrows;
      }
      if (state.execHangs === true) {
        return;
      }
      if (state.execError !== undefined) {
        callback(state.execError, undefined);
        return;
      }
      callback(null, mockResultRows(state, resultSetMetadata, options));
    },
    drop: (): void => {
      if (state.dropError !== undefined) {
        throw state.dropError;
      }
    },
  };

  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const client: MockClient = {
    readyState: "new",
    on(event, listener): MockClient {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return client;
    },
    emit(event, ...args): void {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
    connect(callback): MockClient {
      if (state.connectDelayed === true) {
        state.pendingConnect = callback;
        return client;
      }
      client.readyState = "connected";
      callback(null);
      return client;
    },
    prepare(_sql, callback): MockClient {
      callback(state.prepareError ?? null, statement);
      return client;
    },
    exec(sql, callback): MockClient {
      if (sql.startsWith("SET SCHEMA") && state.schemaHangs === true) {
        state.pendingSchema = (error): void => {
          callback(error, []);
        };
        return client;
      }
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
      client.emit("close", false);
    },
    destroy(error): void {
      state.destroyCount = (state.destroyCount ?? 0) + 1;
      state.destroyErrors = [...(state.destroyErrors ?? []), error];
      client.readyState = "closed";
      client.emit("close", true);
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
    execCalls: [],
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
  it("keeps the hdb client, whose settings hold the password, out of an inspected connection", async () => {
    const state = mockState();
    const connection = await openMockConnection(state);
    // hdb's Client keeps its connect options, the password included, in `_settings`.
    Reflect.set(state.clients[0] ?? {}, "_settings", { password: "db-password", ca: "CA-CERT" });

    const shown = `${inspect(connection, { depth: null, showHidden: true })}${JSON.stringify(connection)}`;
    expect(shown).not.toContain("db-password");
    expect(shown).not.toContain("CA-CERT");
  });

  it("preserves a successful query result when statement cleanup fails", async () => {
    const state = mockState({ dropError: new Error("drop failed") });
    const connection = await openMockConnection(state);

    await expect(connection.exec("SELECT ID FROM T", [])).resolves.toMatchObject({
      rows: [{ ID: 1 }],
    });
  });

  it("closes an opened client when schema setup fails", async () => {
    const state = mockState({ schemaError: Object.assign(new Error("schema failed"), { code: 260 }) });

    const failure = openMockConnection(state);
    await expect(failure).rejects.toThrow("schema failed");
    await expect(failure).rejects.toMatchObject({ databaseCode: 260 });
    expect(state.disconnectCount).toBe(1);
    expect(state.closeCount).toBe(1);
  });

  it("does not pass a servername to createClient on the direct path", async () => {
    const state = mockState();
    await openMockConnection(state);

    expect(state.createClientOptions).toMatchObject({
      host: connectParams.host,
      useTLS: true,
    });
    expect(state.createClientOptions).not.toHaveProperty("servername");
  });

  it("passes an explicit servername to createClient for a tunneled connection", async () => {
    const state = mockState();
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
    const state = mockState();
    await openMockConnection(state);

    expect(state.createClientOptions).toMatchObject({ disableCloudRedirect: true });
  });

  it("disables cloud redirect unconditionally on the tunneled path", async () => {
    const state = mockState();
    await openMockConnection(state, {
      ...connectParams,
      host: "127.0.0.1",
      port: 39999,
      servername: connectParams.host,
    });

    expect(state.createClientOptions).toMatchObject({ disableCloudRedirect: true });
  });

  // hdb starts a fixed 5 s timer for its initialization reply once the TLS handshake is done,
  // so a busy server failed the login long before the caller's connect timeout.
  it("gives hdb's initialization reply the caller's whole connect timeout", async () => {
    const state = mockState();
    await openMockConnection(state, { ...connectParams, connectTimeoutMs: 45_000 });

    expect(state.createClientOptions).toMatchObject({ initializationTimeout: 45_000 });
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

  it("asks hdb for array rows and keeps every value of same-named columns", async () => {
    const state = mockState({
      resultSetMetadata: [
        { columnName: "ID", columnDisplayName: "ID", dataType: 11, length: 36, fraction: 0 },
        { columnName: "ID", columnDisplayName: "ID", dataType: 11, length: 36, fraction: 0 },
      ],
      arrayRows: [["a-1", "b-1"]],
    });
    const connection = await openMockConnection(state);

    const result = await connection.exec("SELECT A.ID, B.ID FROM T A, T B", []);

    expect(state.execCalls[0]?.options).toEqual({ rowsAsArray: true });
    expect(result.columns).toEqual([
      { name: "ID", typeName: "NVARCHAR" },
      { name: "ID_2", typeName: "NVARCHAR", sourceName: "ID" },
    ]);
    expect(result.rows).toEqual([{ ID: "a-1", ID_2: "b-1" }]);
  });

  it("refuses a value its placeholder type cannot hold before hdb executes the statement", async () => {
    const state = mockState({ parameterMetadata: [{ dataType: 3, ioType: 1 }] });
    const connection = await openMockConnection(state);

    await expect(connection.exec("SELECT ID FROM T WHERE ATTEMPTS = ?", ["0.7"])).rejects.toThrow(
      'Parameter 1 must be a whole number for an INTEGER placeholder; received "0.7"',
    );
    expect(state.execCalls).toEqual([]);
  });

  it("hands hdb the checked values, with true/false bound for a BOOLEAN placeholder", async () => {
    const state = mockState({
      parameterMetadata: [
        { dataType: 1, ioType: 1 },
        { dataType: 11, ioType: 1 },
      ],
    });
    const connection = await openMockConnection(state);

    await connection.exec("SELECT ID FROM T WHERE FLAG = ? AND NAME = ?", ["true", "0.7"]);

    expect(state.execCalls[0]?.values).toEqual([1, "0.7"]);
  });

  it("hands hdb a number for a text placeholder as its text, which hdb's string writer takes", async () => {
    const state = mockState({ parameterMetadata: [{ dataType: 11, ioType: 1 }] });
    const connection = await openMockConnection(state);

    await connection.exec("SELECT ID FROM T WHERE NAME = ?", [12345]);

    expect(state.execCalls[0]?.values).toEqual(["12345"]);
  });

  it("refuses nested-array parameters before hdb runs anything, which it would run as a batch", async () => {
    const state = mockState({
      parameterMetadata: [
        { dataType: 11, ioType: 1 },
        { dataType: 11, ioType: 1 },
      ],
    });
    const untyped: UntypedConnection = await openMockConnection(state);

    await expect(untyped.exec("UPDATE T SET A = ? WHERE B = ?", [["a", "b"], ["c", "d"]])).rejects.toMatchObject({
      code: "QUERY",
      message:
        "Parameter 1 must be a single value such as a string, number, Date or Buffer; received an array of 2 items. " +
        "Each ? takes one value: for a list, write one ? per item, such as IN (?, ?)",
    });
    expect(state.execCalls).toEqual([]);
  });

  it("fails a running statement with a connection error when the connection closes under it", async () => {
    const state = mockState({ execHangs: true });
    const connection = await openMockConnection(state);

    const running = connection.exec("SELECT ID FROM T", []);
    state.clients[0]?.emit("close", true);

    await expect(running).rejects.toMatchObject({
      code: "CONNECTION",
      message: "HANA connection closed before the statement's result arrived",
    });
    expect(connection.isClosed()).toBe(true);
  });

  it("fails a running statement with the connection error hdb reports", async () => {
    const state = mockState({ execHangs: true });
    const connection = await openMockConnection(state);

    const running = connection.exec("SELECT ID FROM T", []);
    state.clients[0]?.emit("error", new Error("read ECONNRESET"));

    await expect(running).rejects.toMatchObject({
      code: "CONNECTION",
      message: "HANA connection failed before the statement's result arrived: read ECONNRESET",
    });
  });

  it("refuses new statements once the connection was lost", async () => {
    const state = mockState();
    const connection = await openMockConnection(state);
    state.clients[0]?.emit("close", true);

    await expect(connection.exec("SELECT ID FROM T", [])).rejects.toMatchObject({
      code: "CONNECTION",
      message: "HANA connection is closed",
    });
    expect(state.execCalls).toEqual([]);
  });

  it("does not treat its own close as a lost connection", async () => {
    const state = mockState();
    const connection = await openMockConnection(state);

    await expect(connection.close()).resolves.toBeUndefined();
    expect(connection.isClosed()).toBe(true);
  });

  it("drops the socket at once on destroy and fails the running statement", async () => {
    const state = mockState({ execHangs: true });
    const connection = await openMockConnection(state);
    const running = connection.exec("SELECT ID FROM T", []);
    await Promise.resolve();

    connection.destroy?.();

    await expect(running).rejects.toMatchObject({
      code: "CONNECTION",
      message: "HANA connection was dropped before the statement's result arrived",
    });
    expect(state.destroyCount).toBe(1);
    expect(state.disconnectCount).toBe(0);
    expect(connection.isClosed()).toBe(true);
  });

  it("fails a statement still running when its own close ends the connection", async () => {
    const state = mockState({ execHangs: true });
    const connection = await openMockConnection(state);
    const running = connection.exec("SELECT ID FROM T", []);
    await Promise.resolve();

    await connection.close();

    await expect(running).rejects.toMatchObject({ code: "CONNECTION" });
  });

  it("reports a socket failure that hdb passes to the statement as a connection error", async () => {
    const closedByServer = Object.assign(new Error("Connection closed by server"), { code: "EHDBCLOSE" });
    const state = mockState({ execError: closedByServer });
    const connection = await openMockConnection(state);

    await expect(connection.exec("SELECT ID FROM T", [])).rejects.toMatchObject({
      code: "CONNECTION",
      message: "HANA connection failed before the statement's result arrived: Connection closed by server",
    });
  });

  it("words a connection lost before the statement even started so that it stays true", async () => {
    const alreadyClosed = Object.assign(new Error("Connection closed"), { code: "EHDBCLOSE" });
    const state = mockState({ prepareError: alreadyClosed });
    const connection = await openMockConnection(state);

    await expect(connection.exec("SELECT ID FROM T", [])).rejects.toMatchObject({
      code: "CONNECTION",
      message: "HANA connection failed before the statement's result arrived: Connection closed",
    });
    expect(state.execCalls).toEqual([]);
  });

  it("wraps an error hdb throws while sending a statement", async () => {
    const state = mockState({ execThrows: new TypeError("Argument must be a string") });
    const connection = await openMockConnection(state);

    await expect(connection.exec("SELECT ID FROM T WHERE NAME = ?", [1])).rejects.toMatchObject({
      code: "QUERY",
      message: "Argument must be a string",
    });
  });

  it("drops a connect that is still pending when the connect timeout fires", async () => {
    const state = mockState({ connectDelayed: true });
    mockHdbLibrary(state);
    const { createHdbDriver } = await import("../../src/driver/hdb.js");

    await expect(createHdbDriver().connect({ ...connectParams, connectTimeoutMs: 5 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });

    expect(state.destroyCount).toBe(1);
  });

  // hdb clears its own initialization timer only when the socket fails. Destroyed without an
  // error, that timer, now as long as the connect timeout, would keep the process alive.
  it("destroys a timed-out login with an error, so hdb also stops its own initialization timer", async () => {
    const state = mockState({ connectDelayed: true });
    mockHdbLibrary(state);
    const { createHdbDriver } = await import("../../src/driver/hdb.js");

    await expect(createHdbDriver().connect({ ...connectParams, connectTimeoutMs: 5 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });

    expect(state.destroyErrors).toEqual([expect.any(Error)]);
  });

  it("closes a login that completes after the connect timeout gave up on it", async () => {
    const state = mockState({ connectDelayed: true });
    mockHdbLibrary(state);
    const { createHdbDriver } = await import("../../src/driver/hdb.js");

    await expect(createHdbDriver().connect({ ...connectParams, connectTimeoutMs: 5 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    const closesAtTimeout = state.closeCount;
    state.pendingConnect?.(null);

    expect(state.closeCount).toBe(closesAtTimeout + 1);
  });

  it("bounds SET SCHEMA after login by the connect timeout and drops the stalled connection", async () => {
    const state = mockState({ schemaHangs: true });
    mockHdbLibrary(state);
    const { createHdbDriver } = await import("../../src/driver/hdb.js");

    await expect(createHdbDriver().connect({ ...connectParams, connectTimeoutMs: 20 })).rejects.toMatchObject({
      code: "TIMEOUT",
      message: "HANA connection timed out after 20ms",
    });
    // disconnect() and close() would both wait for the stalled SET SCHEMA.
    expect(state.destroyCount).toBe(1);
    expect(state.disconnectCount).toBe(0);
  }, 2_000);

  it("ignores a SET SCHEMA reply that arrives after the connect timeout gave up", async () => {
    const state = mockState({ schemaHangs: true });
    mockHdbLibrary(state);
    const { createHdbDriver } = await import("../../src/driver/hdb.js");
    await expect(createHdbDriver().connect({ ...connectParams, connectTimeoutMs: 5 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });

    state.pendingSchema?.(null);

    expect(state.destroyCount).toBe(1);
    expect(state.disconnectCount).toBe(0);
    expect(state.closeCount).toBe(0);
  }, 2_000);

  it("gives SET SCHEMA only what the login left of the connect timeout", async () => {
    vi.useFakeTimers();
    try {
      const state = mockState({ connectDelayed: true, schemaHangs: true });
      mockHdbLibrary(state);
      const { createHdbDriver } = await import("../../src/driver/hdb.js");
      const connecting = createHdbDriver().connect({ ...connectParams, connectTimeoutMs: 1_000 });
      let settled = false;
      connecting.catch(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(600);
      state.pendingConnect?.(null);
      await vi.advanceTimersByTimeAsync(399);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(connecting).rejects.toMatchObject({
        code: "TIMEOUT",
        message: "HANA connection timed out after 1000ms",
      });
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);

  it("keeps a connection lost during SET SCHEMA a QueryError without a database code", async () => {
    // The tunnel fallback discards a tunnel whose post-login setup fails this way.
    const closedByServer = Object.assign(new Error("Connection closed by server"), { code: "EHDBCLOSE" });
    const state = mockState({ schemaError: closedByServer });

    const failure = openMockConnection(state);

    await expect(failure).rejects.toMatchObject({
      name: "QueryError",
      code: "QUERY",
      message: "Connection closed by server",
      databaseCode: undefined,
      sqlState: undefined,
    });
    expect(state.disconnectCount).toBe(1);
  });

  it("returns NCLOB text that HANA sent as CESU-8 as UTF-8 bytes", async () => {
    const state = mockState({
      resultSetMetadata: [{ columnName: "NOTE", dataType: 26, length: 0, fraction: 0 }],
      arrayRows: [[Buffer.from([0x61, 0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80])]],
    });
    const connection = await openMockConnection(state);

    const result = await connection.exec("SELECT NOTE FROM T", []);

    expect(result.rows).toEqual([{ NOTE: Buffer.from("a\u{1F600}", "utf8") }]);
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
