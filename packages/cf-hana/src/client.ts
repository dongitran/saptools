import { buildWriteBackupPlan, writeSqlBackup } from "./backup.js";
import type { SqlBackupRecord } from "./backup.js";
import { buildCount, buildDelete, buildInsert, buildSelect, buildUpdate } from "./builder.js";
import { describeColumns, listCatalogObjects, listColumns, listSchemas, listTables } from "./catalog.js";
import type { ColumnListing } from "./catalog.js";
import {
  DEFAULT_AUTO_LIMIT,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
  libraryVersion,
  readSapCredentials,
} from "./config.js";
import { assertStatementAllowed } from "./connection.js";
import type { ConnectionConfig } from "./connection.js";
import { resolveAppBindings, selectBinding, toConnectionTarget } from "./credentials.js";
import type { ResolvedBindings, SelectedConnectionTarget } from "./credentials.js";
import { createDriver } from "./driver/index.js";
import { appendSqlHistory } from "./history.js";
import type { SqlHistoryOperation } from "./history.js";
import type { CatalogObjectInfo } from "./metadata-cache.js";
import { assertSelector, validateConnectOptions, validateQueryOptions } from "./option-checks.js";
import { ConnectionPool } from "./pool.js";
import type { GuardConfig } from "./safety.js";
import { Transaction } from "./transaction.js";
import type {
  ColumnInfo,
  ConnectOptions,
  DbUserRole,
  HanaBinding,
  HanaBindingSummary,
  HanaClientInfo,
  PoolOptions,
  QueryOptions,
  QueryResult,
  QueryRow,
  SelectSpec,
  SqlParam,
  TableInfo,
} from "./types.js";

let explainStatementCounter = 0;

interface SelectedBindingInfo {
  readonly bindingName?: string;
  readonly bindingIndex: number;
  readonly availableBindingNames: readonly string[];
  readonly availableBindings: readonly HanaBindingSummary[];
}

function nextExplainStatementName(): string {
  explainStatementCounter = (explainStatementCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `cf_hana_${String(process.pid)}_${String(Date.now())}_${String(explainStatementCounter)}`;
}

function toPoolOptions(options: ConnectOptions): PoolOptions {
  if (options.pool === false) {
    return { max: 1 };
  }
  return options.pool ?? {};
}

/** The safety settings `options` ask for: neither read-only nor destructive unless set. */
export function connectSafety(options: ConnectOptions): GuardConfig {
  return {
    readOnly: options.readOnly ?? false,
    allowDestructive: options.allowDestructive ?? false,
  };
}

/** Build the frozen per-client connection config, including tunnel-fallback context. */
export function buildConnectionConfig(
  resolved: ResolvedBindings,
  target: SelectedConnectionTarget,
  options: ConnectOptions,
): ConnectionConfig {
  // Only an explicit selector's tunnel fallback logs in to Cloud Foundry again;
  // an ambient one reuses the current `cf` session, so it carries no SAP login.
  const sapCredentials =
    resolved.selectorSource === "explicit"
      ? readSapCredentials({ email: options.email, password: options.password })
      : undefined;
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    schema: target.schema,
    certificate: target.certificate,
    connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    queryTimeoutMs: options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS,
    ...connectSafety(options),
    autoLimit: options.autoLimit ?? DEFAULT_AUTO_LIMIT,
    appName: resolved.appName,
    orgName: resolved.orgName,
    spaceName: resolved.spaceName,
    apiEndpoint: resolved.apiEndpoint,
    selectorSource: resolved.selectorSource,
    tunnelMode: options.tunnel === true ? "always" : "auto",
    refreshTunnel: options.refreshTunnel ?? false,
    ...(sapCredentials === undefined ? {} : { sapCredentials }),
    ...(options.onTunnelStatus === undefined ? {} : { onTunnelStatus: options.onTunnelStatus }),
  };
}

function toSelectedBindingInfo(
  bindings: readonly HanaBinding[],
  selected: HanaBinding,
): SelectedBindingInfo {
  const availableBindingNames = bindings.flatMap((binding) =>
    binding.name === undefined ? [] : [binding.name],
  );
  const availableBindings = bindings.map((binding, index): HanaBindingSummary => ({
    index,
    ...(binding.name === undefined ? {} : { name: binding.name }),
    schema: binding.credentials.schema,
  }));
  return {
    ...(selected.name === undefined ? {} : { bindingName: selected.name }),
    bindingIndex: bindings.indexOf(selected),
    availableBindingNames,
    availableBindings,
  };
}

/**
 * The high-level entry point: a pooled, reusable client for the HANA database
 * bound to a single Cloud Foundry app. Only `info` is a plain field: the pool,
 * and with it every credential, is private, so `console.log(client)` and
 * `JSON.stringify(client)` show the connection identity and nothing secret.
 */
export class HanaClient {
  readonly #pool: ConnectionPool;
  readonly #databaseUser: string;
  /** The pool's safety settings; given them, the client refuses a statement before borrowing a connection. */
  readonly #safety: GuardConfig | undefined;

  constructor(
    pool: ConnectionPool,
    readonly info: HanaClientInfo,
    databaseUser = "",
    safety?: GuardConfig,
  ) {
    this.#pool = pool;
    this.#databaseUser = databaseUser;
    this.#safety = safety;
  }

  /** The HANA user the client logs in as; a getter, so logging the client leaves it out. */
  get databaseUser(): string {
    return this.#databaseUser;
  }

  /**
   * Open a client for a `region/org/space/app` selector (or a bare app name).
   * The selector and options are checked first, so a bad value fails as
   * CONFIG before any Cloud Foundry lookup.
   */
  static async connect(selector: string, options?: ConnectOptions): Promise<HanaClient> {
    assertSelector(selector);
    const checked = validateConnectOptions(options);
    const resolved = await resolveAppBindings(selector, checked);
    const role: DbUserRole = checked.role ?? "runtime";
    const binding = selectBinding(resolved.bindings, checked);
    const bindingInfo = toSelectedBindingInfo(resolved.bindings, binding);
    const target = toConnectionTarget(binding, role);
    const driver = createDriver();
    const config = buildConnectionConfig(resolved, target, checked);
    const poolOptions = toPoolOptions(checked);

    const info: HanaClientInfo = {
      selector: resolved.selector,
      appName: resolved.appName,
      host: target.host,
      schema: target.schema,
      role,
      driver: driver.name,
      credentialSource: resolved.source,
      selectorSource: resolved.selectorSource,
      regionConfirmed: resolved.regionConfirmed,
      selectorCanBePinned: resolved.selectorCanBePinned,
      ...bindingInfo,
    };
    const safety: GuardConfig = { readOnly: config.readOnly, allowDestructive: config.allowDestructive };
    return new HanaClient(new ConnectionPool(driver, config, poolOptions), info, target.user, safety);
  }

  /** Run a SELECT (or any read) statement and return typed rows. */
  async query<TRow = QueryRow>(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<QueryResult<TRow>> {
    const resolvedParams = params ?? [];
    const result = await this.#runQuery<TRow>(sql, resolvedParams, options);
    await this.#recordSqlHistory("query", sql, resolvedParams, result);
    return result;
  }

  /** Run a DML/DDL statement and return its affected-row count. */
  async execute(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<QueryResult> {
    const resolvedParams = params ?? [];
    const result = await this.#runExecute(sql, resolvedParams, options);
    await this.#recordSqlHistory("execute", sql, resolvedParams, result);
    return result;
  }

  /** Back up pre-image rows required by a supported write before the caller runs it. */
  async backupWriteStatement(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<SqlBackupRecord | undefined> {
    const checked = validateQueryOptions(options);
    const resolvedParams = params ?? [];
    const plan = buildWriteBackupPlan(sql, resolvedParams);
    if (plan === undefined) {
      return undefined;
    }
    this.#assertRunnable(plan.statementSql, resolvedParams, checked);

    return await this.#pool.withConnection(async (connection) => {
      connection.assertAllowed(plan.statementSql, checked);
      const backupQueryOptions: QueryOptions = {
        autoLimit: false,
        ...(checked.timeoutMs === undefined ? {} : { timeoutMs: checked.timeoutMs }),
      };
      const result = await connection.query(plan.selectSql, plan.selectParams, backupQueryOptions);
      return await writeSqlBackup({
        operation: plan.operation,
        statementSql: plan.statementSql,
        statementParams: resolvedParams,
        selectSql: plan.selectSql,
        selectParams: plan.selectParams,
        result,
        selector: this.info.selector,
        schema: this.info.schema,
        bindingName: this.info.bindingName,
        bindingIndex: this.info.bindingIndex,
        host: this.info.host,
      });
    }, checked.timeoutMs);
  }

  /** Run a typed `SELECT` built from a spec, recorded in SQL history like `query()`. */
  async selectFrom<TRow = QueryRow>(spec: SelectSpec): Promise<QueryResult<TRow>> {
    const built = buildSelect(spec);
    return await this.query<TRow>(built.sql, built.params);
  }

  /** Count rows in a table, optionally filtered. Helper SQL: not recorded in SQL history. */
  async count(spec: Pick<SelectSpec, "schema" | "table" | "where">): Promise<number> {
    const built = buildCount(spec);
    const result = await this.#runQuery<{ COUNT: number }>(built.sql, built.params);
    return result.rows[0]?.COUNT ?? 0;
  }

  /** Insert a single row, recorded in SQL history like `execute()`. */
  async insertInto(
    schema: string,
    table: string,
    values: Readonly<Record<string, SqlParam>>,
  ): Promise<QueryResult> {
    const built = buildInsert(schema, table, values);
    return await this.execute(built.sql, built.params);
  }

  /** Update rows matching a non-empty `where` filter, recorded in SQL history like `execute()`. */
  async update(
    schema: string,
    table: string,
    values: Readonly<Record<string, SqlParam>>,
    where: Readonly<Record<string, SqlParam>>,
  ): Promise<QueryResult> {
    const built = buildUpdate(schema, table, values, where);
    return await this.execute(built.sql, built.params);
  }

  /** Delete rows matching a non-empty `where` filter, recorded in SQL history like `execute()`. */
  async deleteFrom(
    schema: string,
    table: string,
    where: Readonly<Record<string, SqlParam>>,
  ): Promise<QueryResult> {
    const built = buildDelete(schema, table, where);
    return await this.execute(built.sql, built.params);
  }

  /**
   * Run `work` inside a transaction, auto-committing on success. Each statement
   * `tx` runs is recorded in SQL history as it succeeds, so a statement of a
   * transaction that later rolls back stays recorded too.
   */
  async transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return await this.#pool.withConnection(async (connection) => {
      await connection.setAutoCommit(false);
      const tx = new Transaction(connection, async (operation, sql, params, result) => {
        await this.#recordSqlHistory(operation, sql, params, result);
      });
      try {
        const result = await work(tx);
        if (!tx.isFinished) {
          await tx.commit();
        }
        return result;
      } catch (error) {
        if (!tx.isFinished) {
          try {
            await tx.rollback();
          } catch {
            // Preserve the original error; ignore a rollback failure.
          }
        }
        throw error;
      } finally {
        await connection.setAutoCommit(true);
      }
    });
  }

  /** List every schema visible to the connected user. */
  async listSchemas(): Promise<readonly string[]> {
    return await this.#pool.withConnection((connection) => listSchemas(connection));
  }

  /** List the tables in a schema. */
  async listTables(schema: string): Promise<readonly TableInfo[]> {
    return await this.#pool.withConnection((connection) => listTables(connection, schema));
  }

  /** List table, view and synonym names in a schema for typo suggestions. */
  async listCatalogObjects(schema: string): Promise<readonly CatalogObjectInfo[]> {
    return await this.#pool.withConnection((connection) => listCatalogObjects(connection, schema));
  }

  /** List the columns of a table or view, or of the object a synonym stands for. */
  async listColumns(schema: string, table: string): Promise<readonly ColumnInfo[]> {
    return await this.#pool.withConnection((connection) =>
      listColumns(connection, schema, table),
    );
  }

  /** Like `listColumns`, also naming the object when the name is a synonym. */
  async describeColumns(schema: string, table: string): Promise<ColumnListing> {
    return await this.#pool.withConnection((connection) =>
      describeColumns(connection, schema, table),
    );
  }

  /** Return the HANA execution plan for a statement. */
  async explain(sql: string, params?: readonly SqlParam[]): Promise<QueryResult> {
    this.#assertRunnable(sql, params ?? [], {});
    return await this.#pool.withConnection(async (connection) => {
      connection.assertAllowed(sql);
      const statementName = nextExplainStatementName();
      await connection.executeInternal(
        `EXPLAIN PLAN SET STATEMENT_NAME = '${statementName}' FOR ${sql}`,
        params,
      );
      const cleanup = async (): Promise<void> => {
        await connection.executeInternal(
          "DELETE FROM EXPLAIN_PLAN_TABLE WHERE STATEMENT_NAME = ?",
          [statementName],
        );
      };
      let queryCompleted = false;
      try {
        const result = await connection.query(
          "SELECT OPERATOR_NAME, TABLE_NAME, TABLE_TYPE, EXECUTION_ENGINE " +
            "FROM EXPLAIN_PLAN_TABLE WHERE STATEMENT_NAME = ? ORDER BY OPERATOR_ID",
          [statementName],
        );
        queryCompleted = true;
        await cleanup();
        return result;
      } catch (error) {
        if (!queryCompleted) {
          try {
            await cleanup();
          } catch {
            // Preserve the original explain-plan read error.
          }
        }
        throw error;
      }
    });
  }

  /**
   * Run `SELECT 1 FROM DUMMY` on a pooled connection and return the elapsed
   * milliseconds. The first call includes opening the connection; later calls
   * reuse it and measure the round trip. Helper SQL stays out of SQL history.
   */
  async ping(): Promise<number> {
    const started = Date.now();
    await this.#runQuery("SELECT 1 FROM DUMMY", [], { autoLimit: false });
    return Date.now() - started;
  }

  /** Close every pooled connection. The client must not be used afterwards. */
  async close(): Promise<void> {
    await this.#pool.drain();
  }

  /**
   * Borrowing a connection can mean opening one, a HANA login and a new
   * server session, so a statement that would be refused is refused first.
   * The connection checks it again when it runs it.
   */
  #assertRunnable(sql: string, params: readonly SqlParam[], options: QueryOptions): void {
    if (this.#safety !== undefined) {
      assertStatementAllowed(sql, params, this.#safety, options);
    }
  }

  async #runQuery<TRow = QueryRow>(
    sql: string,
    params: readonly SqlParam[],
    rawOptions?: QueryOptions,
  ): Promise<QueryResult<TRow>> {
    const options = validateQueryOptions(rawOptions);
    this.#assertRunnable(sql, params, options);
    return await this.#pool.withConnection(
      (connection) => connection.query<TRow>(sql, params, options),
      options.timeoutMs,
    );
  }

  async #runExecute(
    sql: string,
    params: readonly SqlParam[],
    rawOptions?: QueryOptions,
  ): Promise<QueryResult> {
    const options = validateQueryOptions(rawOptions);
    this.#assertRunnable(sql, params, options);
    return await this.#pool.withConnection(
      (connection) => connection.execute(sql, params, options),
      options.timeoutMs,
    );
  }

  async #recordSqlHistory<TRow>(
    operation: SqlHistoryOperation,
    sql: string,
    params: readonly SqlParam[],
    result: QueryResult<TRow>,
  ): Promise<void> {
    try {
      await appendSqlHistory({
        version: libraryVersion(),
        operation,
        selector: this.info.selector,
        appName: this.info.appName,
        schema: this.info.schema,
        role: this.info.role,
        statement: result.statement,
        sql,
        paramCount: params.length,
        rowCount: result.rowCount,
        truncated: result.truncated,
        elapsedMs: result.elapsedMs,
      });
    } catch {
      // History is diagnostic local state; never fail a successful SQL statement.
    }
  }
}
