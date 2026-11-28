import { DEFAULT_POOL_IDLE_MS, DEFAULT_POOL_MAX } from "./config.js";
import { Connection } from "./connection.js";
import type { ConnectionConfig } from "./connection.js";
import type { HanaDriver } from "./driver/types.js";
import { CfHanaError } from "./errors.js";
import { assertPoolFields } from "./option-checks.js";
import type { PoolOptions } from "./types.js";

interface IdleEntry {
  readonly connection: Connection;
  readonly since: number;
}

interface Waiter {
  readonly resolve: (connection: Connection) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: NodeJS.Timeout;
}

async function closeQuietly(connection: Connection): Promise<void> {
  try {
    await connection.close();
  } catch {
    // Best-effort close.
  }
}

function acquireTimeoutError(waitMs: number, maxSize: number): CfHanaError {
  return new CfHanaError(
    "TIMEOUT",
    `Timed out after ${String(waitMs)}ms waiting for a free pooled connection ` +
      `(pool.max ${String(maxSize)}, all in use). ` +
      "Inside client.transaction(), run statements through tx.query()/tx.execute(): " +
      "a client call there needs a second connection.",
  );
}

/**
 * A process-local, in-memory pool of HANA connections. It holds no shared disk
 * state, so multiple pools (in this or other processes) are fully independent.
 * Its state is in private fields, so logging a pool never prints the
 * credentials its config and connections hold.
 */
export class ConnectionPool {
  readonly #driver: HanaDriver;
  readonly #config: ConnectionConfig;
  readonly #idle: IdleEntry[] = [];
  readonly #busy = new Set<Connection>();
  readonly #waiters: Waiter[] = [];
  readonly #maxSize: number;
  readonly #idleTimeoutMs: number;
  readonly #acquireTimeoutMs: number | undefined;
  #created = 0;
  #draining = false;

  constructor(driver: HanaDriver, config: ConnectionConfig, options?: PoolOptions) {
    if (options !== undefined) {
      assertPoolFields(options);
    }
    this.#driver = driver;
    this.#config = config;
    this.#maxSize = options?.max ?? DEFAULT_POOL_MAX;
    this.#idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_POOL_IDLE_MS;
    this.#acquireTimeoutMs = options?.acquireTimeoutMs;
  }

  /** Total connections currently owned by the pool (idle + busy). */
  get size(): number {
    return this.#created;
  }

  /** Connections currently idle and immediately reusable. */
  get available(): number {
    return this.#idle.length;
  }

  /**
   * Borrow a connection, opening or queueing as needed. With every connection
   * in use, the call waits `pool.acquireTimeoutMs`, else `callTimeoutMs` (the
   * calling statement's own timeout), else the configured query timeout, and
   * then fails: a wait that cannot end, such as a client call inside a
   * transaction holding the only connection, would otherwise hang for good.
   */
  async acquire(callTimeoutMs?: number): Promise<Connection> {
    if (this.#draining) {
      throw new CfHanaError("POOL_CLOSED", "Connection pool is draining");
    }

    const reused = this.#takeIdleConnection();
    if (reused !== undefined) {
      this.#busy.add(reused);
      return reused;
    }

    if (this.#created < this.#maxSize) {
      return await this.#openBusyConnection();
    }

    return await this.#waitForConnection(
      this.#acquireTimeoutMs ?? callTimeoutMs ?? this.#config.queryTimeoutMs,
    );
  }

  /** Return a borrowed connection to the pool. */
  release(connection: Connection): void {
    if (!this.#busy.delete(connection)) {
      return;
    }

    if (connection.isClosed) {
      this.#created -= 1;
      this.#servePendingWaiters();
      return;
    }

    const waiter = this.#takeWaiter();
    if (waiter !== undefined) {
      this.#busy.add(connection);
      waiter.resolve(connection);
      return;
    }

    if (this.#draining) {
      this.#created -= 1;
      void closeQuietly(connection);
      return;
    }

    this.#idle.push({ connection, since: Date.now() });
  }

  /** Run `work` with a borrowed connection, releasing it afterwards. */
  async withConnection<T>(
    work: (connection: Connection) => Promise<T>,
    callTimeoutMs?: number,
  ): Promise<T> {
    const connection = await this.acquire(callTimeoutMs);
    try {
      return await work(connection);
    } finally {
      this.release(connection);
    }
  }

  /** Reject queued waiters and close idle connections. */
  async drain(): Promise<void> {
    this.#draining = true;

    let waiter = this.#takeWaiter();
    while (waiter !== undefined) {
      waiter.reject(new CfHanaError("POOL_CLOSED", "Connection pool was drained"));
      waiter = this.#takeWaiter();
    }

    const idleConnections = this.#idle.splice(0).map((entry) => entry.connection);
    this.#created -= idleConnections.length;
    await Promise.all(idleConnections.map((connection) => closeQuietly(connection)));
  }

  #waitForConnection(waitMs: number): Promise<Connection> {
    return new Promise<Connection>((resolve, reject) => {
      // Not unref'd: while every connection is held, letting the process exit
      // here would leave this call unsettled instead of failing it.
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#dropWaiter(waiter);
          reject(acquireTimeoutError(waitMs, this.#maxSize));
        }, waitMs),
      };
      this.#waiters.push(waiter);
    });
  }

  /** The next waiter in line, its wait over: the caller serves or rejects it. */
  #takeWaiter(): Waiter | undefined {
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
    }
    return waiter;
  }

  #dropWaiter(waiter: Waiter): void {
    const index = this.#waiters.indexOf(waiter);
    if (index !== -1) {
      this.#waiters.splice(index, 1);
    }
  }

  #takeIdleConnection(): Connection | undefined {
    for (;;) {
      const entry = this.#idle.pop();
      if (entry === undefined) {
        return undefined;
      }
      if (entry.connection.isClosed) {
        this.#created -= 1;
        continue;
      }
      if (this.#idleTimeoutMs > 0 && Date.now() - entry.since > this.#idleTimeoutMs) {
        this.#created -= 1;
        void closeQuietly(entry.connection);
        continue;
      }
      return entry.connection;
    }
  }

  async #openBusyConnection(): Promise<Connection> {
    this.#created += 1;
    let connection: Connection;
    try {
      connection = await Connection.open(this.#driver, this.#config);
    } catch (error) {
      this.#created -= 1;
      // The slot this open held is free again: a caller queued behind it
      // would otherwise wait out its whole acquire timeout.
      this.#servePendingWaiters();
      throw error;
    }
    this.#busy.add(connection);
    return connection;
  }

  #servePendingWaiters(): void {
    while (this.#waiters.length > 0 && this.#created < this.#maxSize) {
      const waiter = this.#takeWaiter();
      if (waiter === undefined) {
        return;
      }
      this.#created += 1;
      void Connection.open(this.#driver, this.#config).then(
        (connection) => {
          this.#busy.add(connection);
          waiter.resolve(connection);
        },
        (error: unknown) => {
          this.#created -= 1;
          waiter.reject(error);
          this.#servePendingWaiters();
        },
      );
    }
  }
}
