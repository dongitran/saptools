import type { SapCredentials } from "./config.js";
import type { DriverConnection, HanaDriver } from "./driver/types.js";
import { CfHanaError } from "./errors.js";
import { assertValidAutoLimit, validateQueryOptions } from "./option-checks.js";
import { normalizeResultRows } from "./result-normalize.js";
import { applyAutoLimit, assertGuardAllows } from "./safety.js";
import type { GuardConfig } from "./safety.js";
import { assertParamArity, classifyStatement } from "./statements.js";
import { connectWithTunnelFallback } from "./tunnel/fallback.js";
import type {
  QueryOptions,
  QueryResult,
  QueryRow,
  SelectorSource,
  SqlParam,
} from "./types.js";

export interface ConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly schema: string;
  readonly certificate: string;
  readonly connectTimeoutMs: number;
  readonly queryTimeoutMs: number;
  readonly readOnly: boolean;
  readonly allowDestructive: boolean;
  readonly autoLimit: number | false;
  /** The resolved Cloud Foundry app/org/space/API this connection targets. */
  readonly appName: string;
  readonly orgName: string;
  readonly spaceName: string;
  readonly apiEndpoint: string;
  readonly selectorSource: SelectorSource;
  /**
   * SAP BTP identity for the tunnel fallback's isolated CF session. Set only
   * for an explicit selector: an ambient one's tunnel reuses the current
   * `cf` session, so it never needs them.
   */
  readonly sapCredentials?: SapCredentials;
  /** `"always"` skips the direct attempt and connects via a tunnel immediately. */
  readonly tunnelMode: "auto" | "always";
  /** Bypasses a cached/live tunnel and forces a fresh establishment attempt. */
  readonly refreshTunnel: boolean;
  /** CLI-only stderr visibility hook; left unset, the library stays silent. */
  readonly onTunnelStatus?: (message: string) => void;
}

interface RunOptions {
  readonly bypassSafety?: boolean;
}

/** A per-call `allowDestructive` wins over the configured one; read-only mode cannot be lifted per call. */
function effectiveGuard(safety: GuardConfig, options: QueryOptions): GuardConfig {
  return {
    readOnly: safety.readOnly,
    allowDestructive: options.allowDestructive ?? safety.allowDestructive,
  };
}

/**
 * Refuse a statement before it is sent: the safety guard first, so under
 * read-only a write is refused as a write whatever its parameters, then the
 * parameter count. Neither needs the database, so callers can run this
 * before they resolve credentials or borrow a connection.
 */
export function assertStatementAllowed(
  sql: string,
  params: readonly SqlParam[],
  safety: GuardConfig,
  options: QueryOptions = {},
): void {
  assertGuardAllows(sql, effectiveGuard(safety, options));
  assertParamArity(sql, params);
}

function boundedRows(
  rows: readonly Record<string, SqlParam>[],
  requestedLimit: number | undefined,
): {
  readonly rows: readonly Record<string, SqlParam>[];
  readonly truncated: boolean;
} {
  if (requestedLimit === undefined) {
    return { rows, truncated: false };
  }
  return {
    rows: rows.slice(0, requestedLimit),
    truncated: rows.length > requestedLimit,
  };
}

async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(
        new CfHanaError("TIMEOUT", `Statement timed out after ${String(timeoutMs)}ms`),
      );
    }, timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * A single HANA connection: applies the safety guard, auto-limit, and timeouts.
 * Its driver connection and config are private fields, so logging a connection
 * (or a transaction holding one) never prints the credentials they hold.
 */
export class Connection {
  readonly #driverConnection: DriverConnection;
  readonly #config: ConnectionConfig;

  private constructor(driverConnection: DriverConnection, config: ConnectionConfig) {
    this.#driverConnection = driverConnection;
    this.#config = config;
  }

  static async open(driver: HanaDriver, config: ConnectionConfig): Promise<Connection> {
    const driverConnection = await connectWithTunnelFallback(driver, config);
    return new Connection(driverConnection, config);
  }

  async query<TRow = QueryRow>(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<QueryResult<TRow>> {
    const result = await this.#run(sql, params ?? [], options);
    // The driver returns untyped rows; the caller asserts the row shape via TRow.
    return result as unknown as QueryResult<TRow>;
  }

  async execute(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<QueryResult> {
    return await this.#run(sql, params ?? [], options);
  }

  assertAllowed(sql: string, options?: QueryOptions): void {
    assertGuardAllows(sql, effectiveGuard(this.#config, validateQueryOptions(options)));
  }

  async executeInternal(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<QueryResult> {
    return await this.#run(sql, params ?? [], options, { bypassSafety: true });
  }

  async setAutoCommit(enabled: boolean): Promise<void> {
    await this.#driverConnection.setAutoCommit(enabled);
  }

  async commit(): Promise<void> {
    await this.#driverConnection.commit();
  }

  async rollback(): Promise<void> {
    await this.#driverConnection.rollback();
  }

  async close(): Promise<void> {
    await this.#driverConnection.close();
  }

  get isClosed(): boolean {
    return this.#driverConnection.isClosed();
  }

  async #run(
    sql: string,
    params: readonly SqlParam[],
    rawOptions: QueryOptions | undefined,
    runOptions: RunOptions = {},
  ): Promise<QueryResult> {
    const options = validateQueryOptions(rawOptions);
    if (runOptions.bypassSafety === true) {
      assertParamArity(sql, params);
    } else {
      assertStatementAllowed(sql, params, this.#config, options);
    }

    const kind = classifyStatement(sql);
    const autoLimit = options.autoLimit ?? this.#config.autoLimit;
    assertValidAutoLimit(autoLimit);
    const limited =
      kind === "select" ? applyAutoLimit(sql, autoLimit) : { sql, applied: false };
    const timeoutMs = options.timeoutMs ?? this.#config.queryTimeoutMs;

    const started = Date.now();
    const execResult = await withTimeout(
      this.#driverConnection.exec(limited.sql, params),
      timeoutMs,
      () => {
        this.#abandon();
      },
    );
    const elapsedMs = Date.now() - started;
    const normalizedRows = normalizeResultRows(execResult.rows, execResult.columns);
    const selected = boundedRows(normalizedRows, limited.requestedLimit);

    return {
      rows: selected.rows,
      columns: execResult.columns,
      rowCount: kind === "select" ? selected.rows.length : execResult.affectedRows,
      statement: kind,
      truncated: selected.truncated,
      elapsedMs,
    };
  }

  /** After a statement timeout: stop the statement on the server too, not just waiting for it. */
  #abandon(): void {
    if (this.#driverConnection.destroy === undefined) {
      void this.#closeQuietly();
      return;
    }
    try {
      this.#driverConnection.destroy();
    } catch {
      // Best-effort; the connection is unusable either way.
    }
  }

  async #closeQuietly(): Promise<void> {
    try {
      await this.#driverConnection.close();
    } catch {
      // Best-effort close after a timeout; the connection is already unusable.
    }
  }
}
