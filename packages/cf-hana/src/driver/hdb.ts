// cspell:words ALPHANUM LONGDATE SECONDDATE DAYDATE SECONDTIME EHDBCLOSE
import { createClient } from "hdb";
import type { HdbClient, HdbClientOptions, HdbColumnMetadata, HdbStatement } from "hdb";

import { CfHanaError, QueryError, databaseCode } from "../errors.js";
import { quoteIdentifier } from "../statements.js";
import type { QueryResultColumn, SqlParam } from "../types.js";

import { bindParameters } from "./hdb-params.js";
import { shapeArrayRows } from "./hdb-rows.js";
import type {
  DriverConnectParams,
  DriverConnection,
  DriverExecResult,
  HanaDriver,
} from "./types.js";

const TYPE_NAMES: Readonly<Record<number, string>> = {
  0: "NULL",
  1: "TINYINT",
  2: "SMALLINT",
  3: "INTEGER",
  4: "BIGINT",
  5: "DECIMAL",
  6: "REAL",
  7: "DOUBLE",
  8: "CHAR",
  9: "VARCHAR",
  10: "NCHAR",
  11: "NVARCHAR",
  12: "BINARY",
  13: "VARBINARY",
  14: "DATE",
  15: "TIME",
  16: "TIMESTAMP",
  25: "CLOB",
  26: "NCLOB",
  27: "BLOB",
  28: "BOOLEAN",
  29: "STRING",
  30: "NSTRING",
  47: "DECIMAL",
  51: "TEXT",
  52: "SHORTTEXT",
  55: "ALPHANUM",
  61: "LONGDATE",
  62: "SECONDDATE",
  63: "DAYDATE",
  64: "SECONDTIME",
};

/** Rows by position, so same-named result columns cannot overwrite each other. */
const ARRAY_ROWS = { rowsAsArray: true } as const;

const TINYINT_TYPE_CODE = 1;
/**
 * hdb negotiates data format version 1, where the server sends BOOLEAN with
 * the TINYINT type code. The column length still tells them apart: a genuine
 * TINYINT always reports 3, while BOOLEAN reports 5 for columns and functions
 * and 1 for literals. Any other length stays TINYINT, which keeps the values
 * numeric exactly as before.
 */
const BOOLEAN_AS_TINYINT_LENGTHS = new Set([1, 5]);

function typeName(column: HdbColumnMetadata): string {
  if (column.dataType === TINYINT_TYPE_CODE && BOOLEAN_AS_TINYINT_LENGTHS.has(column.length)) {
    return "BOOLEAN";
  }
  return TYPE_NAMES[column.dataType] ?? `TYPE_${String(column.dataType)}`;
}

function extractSqlState(error: Error): string | undefined {
  const value = (error as { readonly sqlState?: unknown }).sqlState;
  return typeof value === "string" ? value : undefined;
}

function toQueryError(error: Error): QueryError {
  const sqlState = extractSqlState(error);
  const code = databaseCode(error);
  return new QueryError(error.message, {
    cause: error,
    ...(sqlState === undefined ? {} : { sqlState }),
    ...(code === undefined ? {} : { databaseCode: code }),
  });
}

/** Socket-level failures hdb reports through a request's callback when the connection ends. */
const CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  "EHDBCLOSE",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTCONN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
]);

/**
 * Worded so it stays true whether the statement was running or had not even
 * been sent yet when the connection was lost.
 */
function connectionFailedError(error: Error): CfHanaError {
  return new CfHanaError(
    "CONNECTION",
    `HANA connection failed before the statement's result arrived: ${error.message}`,
    { cause: error },
  );
}

/** A failed request: a lost connection is a CONNECTION error, anything else a QueryError. */
function toRequestError(error: Error): CfHanaError {
  if ("code" in error && typeof error.code === "string" && CONNECTION_ERROR_CODES.has(error.code)) {
    return connectionFailedError(error);
  }
  return toQueryError(error);
}

function toColumns(
  metadata: readonly HdbColumnMetadata[] | undefined,
): readonly QueryResultColumn[] {
  if (metadata === undefined) {
    return [];
  }
  return metadata.map((column) => ({
    name: column.columnDisplayName ?? column.columnName ?? "",
    typeName: typeName(column),
  }));
}

function toExecResult(statement: HdbStatement, raw: unknown): DriverExecResult {
  if (typeof raw === "number") {
    return { rows: [], columns: [], affectedRows: raw };
  }
  if (Array.isArray(raw)) {
    const shaped = shapeArrayRows(
      toColumns(statement.resultSetMetadata),
      raw as readonly (readonly SqlParam[])[],
    );
    return { rows: shaped.rows, columns: shaped.columns, affectedRows: 0 };
  }
  return { rows: [], columns: [], affectedRows: 0 };
}

type FailRunning = (error: CfHanaError) => void;

/**
 * When hdb's socket closes, hdb drops the reply callback of the request in
 * flight, so a statement that was running would never settle: the CLI then
 * hung or exited with Node's "unsettled top-level await" code 13. Listening
 * to the client's close and error events lets every running statement fail
 * with a connection error instead, and later statements fail at once.
 */
class HdbConnection implements DriverConnection {
  private closed = false;
  private lostError: CfHanaError | undefined;
  private readonly running = new Set<FailRunning>();
  /**
   * An ES private field, not a TypeScript `private` one: hdb's Client keeps
   * the password and CA certificate in its settings, and a plain property
   * would show them to anyone who logs or inspects the connection.
   */
  readonly #client: HdbClient;

  constructor(client: HdbClient) {
    this.#client = client;
    client.on("close", () => {
      this.loseConnection(
        new CfHanaError("CONNECTION", "HANA connection closed before the statement's result arrived"),
      );
    });
    client.on("error", (error) => {
      this.loseConnection(connectionFailedError(error));
    });
  }

  async exec(sql: string, params: readonly SqlParam[]): Promise<DriverExecResult> {
    this.assertOpen();
    const statement = await this.prepareStatement(sql);
    try {
      const bound = bindParameters(params, statement.parameterMetadata);
      const raw = await this.executeStatement(statement, bound);
      return toExecResult(statement, raw);
    } finally {
      dropStatementQuietly(statement);
    }
  }

  setAutoCommit(enabled: boolean): Promise<void> {
    this.#client.setAutoCommit(enabled);
    return Promise.resolve();
  }

  async commit(): Promise<void> {
    this.assertOpen();
    await this.track<null>((settle) => {
      this.#client.commit((error) => {
        settle(error, null);
      });
    });
  }

  async rollback(): Promise<void> {
    this.assertOpen();
    await this.track<null>((settle) => {
      this.#client.rollback((error) => {
        settle(error, null);
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await new Promise<void>((resolve) => {
      this.#client.disconnect(() => {
        resolve();
      });
    });
    this.#client.close();
  }

  destroy(): void {
    this.closed = true;
    this.loseConnection(
      new CfHanaError("CONNECTION", "HANA connection was dropped before the statement's result arrived"),
    );
    this.#client.destroy();
  }

  isClosed(): boolean {
    return (
      this.closed ||
      this.lostError !== undefined ||
      this.#client.readyState === "closed" ||
      this.#client.readyState === "disconnected"
    );
  }

  private assertOpen(): void {
    if (this.lostError !== undefined) {
      throw new CfHanaError("CONNECTION", "HANA connection is closed");
    }
  }

  /**
   * Also runs after this side closed or destroyed the connection: hdb drops
   * the callback of a request still in flight whichever side ends it.
   */
  private loseConnection(error: CfHanaError): void {
    this.lostError ??= error;
    for (const fail of this.running) {
      fail(error);
    }
    this.running.clear();
  }

  /** Run one hdb request so that losing the connection fails it instead of leaving it pending. */
  private async track<T>(
    start: (settle: (error: Error | null, value: T) => void) => void,
  ): Promise<T> {
    if (this.lostError !== undefined) {
      throw this.lostError;
    }
    return await new Promise<T>((resolve, reject) => {
      const fail: FailRunning = (error) => {
        reject(error);
      };
      this.running.add(fail);
      const settle = (error: Error | null, value: T): void => {
        this.running.delete(fail);
        if (error) {
          reject(toRequestError(error));
        } else {
          resolve(value);
        }
      };
      try {
        start(settle);
      } catch (error) {
        // hdb can throw while it encodes a request, before anything is sent.
        this.running.delete(fail);
        reject(toRequestError(error instanceof Error ? error : new Error(String(error))));
      }
    });
  }

  private async prepareStatement(sql: string): Promise<HdbStatement> {
    return await this.track<HdbStatement>((settle) => {
      this.#client.prepare(sql, settle);
    });
  }

  private async executeStatement(
    statement: HdbStatement,
    params: readonly unknown[],
  ): Promise<unknown> {
    return await this.track<unknown>((settle) => {
      statement.exec([...params], ARRAY_ROWS, settle);
    });
  }
}

function dropStatementQuietly(statement: HdbStatement): void {
  try {
    statement.drop();
  } catch {
    // Best-effort cleanup; preserve the query result or original query error.
  }
}

/** The tunnel fallback recognizes a connect-phase timeout by this message. */
function connectTimeoutError(timeoutMs: number): CfHanaError {
  return new CfHanaError("TIMEOUT", `HANA connection timed out after ${String(timeoutMs)}ms`);
}

function openClient(client: HdbClient, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      const error = connectTimeoutError(timeoutMs);
      // close() does nothing while the TCP connect is still pending, which
      // left the socket keeping the process alive until the OS gave up. The
      // error matters too: hdb clears its initialization-reply timer, which
      // runs as long as this timeout, only when the socket fails.
      client.destroy(error);
      reject(error);
    }, timeoutMs);
    timer.unref();
    client.connect((error) => {
      if (settled) {
        // The login finished after the timeout gave up on it. Nothing will
        // use this session, and left open it would keep the process alive.
        if (!error) {
          client.close();
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(
          new CfHanaError("CONNECTION", `Failed to connect to HANA: ${error.message}`, {
            cause: error,
          }),
        );
      } else {
        resolve();
      }
    });
  });
}

async function closeClientQuietly(client: HdbClient): Promise<void> {
  try {
    await new Promise<void>((resolve) => {
      client.disconnect(() => {
        resolve();
      });
    });
  } catch {
    // Best-effort cleanup after a partially opened connection.
  }
  try {
    client.close();
  } catch {
    // Best-effort cleanup after a partially opened connection.
  }
}

/**
 * SET SCHEMA within what the login left of the connect timeout: a server that
 * stalls right after login would otherwise hold the connect open forever. Its
 * timeout fails like a login timeout. Its other failures stay QueryErrors, so
 * a lost connection here still carries no database code, which is how the
 * tunnel fallback tells it from a real rejection such as an unknown schema.
 */
function setCurrentSchema(
  client: HdbClient,
  schema: string,
  remainingMs: number,
  timeoutMs: number,
): Promise<void> {
  const statement = `SET SCHEMA ${quoteIdentifier(schema)}`;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (error: CfHanaError | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const timer = setTimeout(() => {
      settle(connectTimeoutError(timeoutMs));
      // disconnect() and close() would both wait for the stalled request first.
      client.destroy();
    }, remainingMs);
    timer.unref();
    try {
      client.exec(statement, (error) => {
        settle(error ? toQueryError(error) : undefined);
      });
    } catch (error) {
      settle(toQueryError(error instanceof Error ? error : new Error(String(error))));
    }
  });
}

function isTimeout(error: unknown): boolean {
  return error instanceof CfHanaError && error.code === "TIMEOUT";
}

async function connectHdb(params: DriverConnectParams): Promise<DriverConnection> {
  const options: HdbClientOptions = {
    host: params.host,
    port: params.port,
    user: params.user,
    password: params.password,
    ca: params.certificate,
    useTLS: true,
    // HANA Cloud can reactively redirect a connection mid-auth to an
    // internal per-node hostname (pod-locality routing). That target is
    // often unreachable outside SAP's own network, and for a tunneled
    // connection it would silently abandon the SSH forward for a fresh,
    // untunneled socket. The original bound host is always a real, working
    // endpoint, so disabling the redirect is safe on the direct path too.
    disableCloudRedirect: true,
    // hdb's own 5 s default failed a busy server's login long before the
    // connect timeout, as "Could not connect to any host", which reads like
    // a host that cannot be reached. The connect timeout below still ends
    // the whole login first, since this timer starts after the handshake.
    initializationTimeout: params.connectTimeoutMs,
    ...(params.servername === undefined ? {} : { servername: params.servername }),
  };
  const client = createClient(options);
  // The login and SET SCHEMA together get one connect timeout.
  const deadline = Date.now() + params.connectTimeoutMs;
  await openClient(client, params.connectTimeoutMs);
  try {
    await setCurrentSchema(
      client,
      params.schema,
      Math.max(0, deadline - Date.now()),
      params.connectTimeoutMs,
    );
  } catch (error) {
    // A timed-out SET SCHEMA already destroyed the client.
    if (!isTimeout(error)) {
      await closeClientQuietly(client);
    }
    throw error;
  }
  return new HdbConnection(client);
}

/** Build the production HANA driver backed by the pure-JavaScript `hdb` library. */
export function createHdbDriver(): HanaDriver {
  return {
    name: "hdb",
    connect: connectHdb,
  };
}
