import type { Connection } from "./connection.js";
import { CfHanaError } from "./errors.js";
import type { SqlHistoryOperation } from "./history.js";
import type { QueryOptions, QueryResult, QueryRow, SqlParam } from "./types.js";

/**
 * Told about each statement a transaction ran successfully, as it finishes;
 * the client writes it to SQL history. It must not throw.
 */
export type StatementRecorder = (
  operation: SqlHistoryOperation,
  sql: string,
  params: readonly SqlParam[],
  result: QueryResult<unknown>,
) => Promise<void>;

/**
 * A HANA transaction bound to one connection with autocommit disabled. Its
 * connection is a private field, so logging a transaction never prints the
 * credentials the connection holds.
 */
export class Transaction {
  readonly #connection: Connection;
  readonly #record: StatementRecorder | undefined;
  #finished = false;

  constructor(connection: Connection, record?: StatementRecorder) {
    this.#connection = connection;
    this.#record = record;
  }

  /** Whether the transaction has already been committed or rolled back. */
  get isFinished(): boolean {
    return this.#finished;
  }

  async query<TRow = QueryRow>(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<QueryResult<TRow>> {
    this.#assertActive();
    const result = await this.#connection.query<TRow>(sql, params, options);
    await this.#record?.("query", sql, params ?? [], result);
    return result;
  }

  async execute(
    sql: string,
    params?: readonly SqlParam[],
    options?: QueryOptions,
  ): Promise<QueryResult> {
    this.#assertActive();
    const result = await this.#connection.execute(sql, params, options);
    await this.#record?.("execute", sql, params ?? [], result);
    return result;
  }

  async commit(): Promise<void> {
    this.#assertActive();
    this.#finished = true;
    await this.#connection.commit();
  }

  async rollback(): Promise<void> {
    this.#assertActive();
    this.#finished = true;
    await this.#connection.rollback();
  }

  #assertActive(): void {
    if (this.#finished) {
      throw new CfHanaError(
        "QUERY",
        "This transaction has already been committed or rolled back",
      );
    }
  }
}
