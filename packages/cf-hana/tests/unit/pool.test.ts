import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import type { ConnectionConfig } from "../../src/connection.js";
import { CfHanaError } from "../../src/errors.js";
import { ConnectionPool } from "../../src/pool.js";
import type { PoolOptions } from "../../src/types.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

function makePool(overrides?: Partial<ConnectionConfig>, poolOptions?: PoolOptions) {
  const driver = new FakeHanaDriver(() => ({}));
  const pool = new ConnectionPool(driver, sampleConnectionConfig(overrides), poolOptions);
  return { driver, pool };
}

/** Pool options as an untyped JavaScript caller can pass them: `name` set to any value. */
function poolWith(name: string, value: unknown): PoolOptions {
  const options: PoolOptions = {};
  Reflect.set(options, name, value);
  return options;
}

/** How a waiter settles, without leaving its rejection unhandled. */
function settlement(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (value: unknown) => ({ resolved: value }),
    (error: unknown) => error,
  );
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve();
}

function waitForMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe("ConnectionPool", () => {
  it("serves a queued caller at once when the open it waited behind fails", async () => {
    const { driver, pool } = makePool(undefined, { max: 1, acquireTimeoutMs: 60_000 });
    driver.connectErrors.push(new Error("login refused"));

    const first = settlement(pool.acquire());
    const second = settlement(pool.acquire());
    const stillWaiting = new Promise((resolve) => {
      setTimeout(() => {
        resolve("still waiting");
      }, 200);
    });

    await expect(first).resolves.toMatchObject({ message: "login refused" });
    await expect(Promise.race([second, stillWaiting])).resolves.toMatchObject({ resolved: expect.anything() });
    expect(driver.connectCount).toBe(2);
    await pool.drain();
  });

  it("opens a connection on acquire and reuses it after release", async () => {
    const { driver, pool } = makePool();
    const first = await pool.acquire();
    pool.release(first);
    const second = await pool.acquire();
    expect(second).toBe(first);
    expect(driver.connectCount).toBe(1);
    expect(pool.size).toBe(1);
  });

  it("caps connections at max and queues further acquires", async () => {
    const { pool } = makePool(undefined, { max: 1 });
    const first = await pool.acquire();
    const pending = pool.acquire();
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await flushMicrotasks();
    expect(resolved).toBe(false);

    pool.release(first);
    const second = await pending;
    expect(second).toBe(first);
  });

  it("releases the connection even when withConnection work throws", async () => {
    const { pool } = makePool();
    await expect(
      pool.withConnection(() => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    expect(pool.available).toBe(1);
  });

  it("drains queued waiters and rejects them", async () => {
    const { pool } = makePool(undefined, { max: 1 });
    await pool.acquire();
    const waiting = pool.acquire();
    await pool.drain();
    await expect(waiting).rejects.toThrow(/drained/);
  });

  it("rejects acquire after the pool is draining", async () => {
    const { pool } = makePool();
    await pool.drain();
    await expect(pool.acquire()).rejects.toThrow(/draining/);
  });

  it("discards a connection that was closed while it was busy", async () => {
    const { driver, pool } = makePool();
    const connection = await pool.acquire();
    driver.connections[0]?.markClosed();
    pool.release(connection);
    expect(pool.size).toBe(0);
  });

  it("serves a queued waiter after a closed connection is released", async () => {
    const { driver, pool } = makePool(undefined, { max: 1 });
    const first = await pool.acquire();
    const pending = pool.acquire();
    driver.connections[0]?.markClosed();
    pool.release(first);
    const second = await pending;
    expect(second).not.toBe(first);
    expect(driver.connectCount).toBe(2);
  });

  it("decrements the connection count when opening a connection fails", async () => {
    const { driver, pool } = makePool();
    driver.connectError = new Error("connect failed");
    await expect(pool.acquire()).rejects.toThrow("connect failed");
    expect(pool.size).toBe(0);
  });

  it("continues serving queued waiters after a replacement connection fails", async () => {
    const { driver, pool } = makePool(undefined, { max: 1 });
    const first = await pool.acquire();
    const failed = pool.acquire();
    const failedResult = failed.catch((error: unknown) => error);
    const next = pool.acquire();

    driver.connectErrors.push(new Error("connect failed"));
    driver.connections[0]?.markClosed();
    pool.release(first);

    const error = await failedResult;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: "connect failed" });
    await waitForMicrotasks();

    const replacement = await next;
    expect(replacement).not.toBe(first);
    expect(driver.connectCount).toBe(3);
    pool.release(replacement);
  });

  it("retires idle connections past the idle timeout", async () => {
    const { driver, pool } = makePool(undefined, { idleTimeoutMs: 10 });
    const first = await pool.acquire();
    pool.release(first);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = await pool.acquire();
    expect(second).not.toBe(first);
    expect(driver.connectCount).toBe(2);
  });
});

describe("ConnectionPool: options", () => {
  it.each([Number.NaN, 1.5, 0, -1, Infinity, "4"])("refuses pool.max %s instead of queueing forever", (max) => {
    expect(() => makePool(undefined, poolWith("max", max))).toThrow(CfHanaError);
    expect(() => makePool(undefined, poolWith("max", max))).toThrow(
      `pool.max must be a positive whole number; received ${typeof max === "string" ? `"${max}"` : String(max)}`,
    );
  });

  it("never opens more connections than a whole pool.max", async () => {
    const { driver, pool } = makePool(undefined, { max: 2, acquireTimeoutMs: 20 });
    await pool.acquire();
    await pool.acquire();

    await expect(pool.acquire()).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(driver.connectCount).toBe(2);
  });

  it.each([-1, 1.5, Number.NaN])("refuses pool.idleTimeoutMs %d", (idleTimeoutMs) => {
    expect(() => makePool(undefined, { idleTimeoutMs })).toThrow(
      `pool.idleTimeoutMs must be zero or a positive whole number; received ${String(idleTimeoutMs)}`,
    );
  });

  it("keeps an idle connection for reuse when pool.idleTimeoutMs is 0", async () => {
    const { driver, pool } = makePool(undefined, { idleTimeoutMs: 0 });
    const first = await pool.acquire();
    pool.release(first);
    await new Promise((resolve) => setTimeout(resolve, 5));

    await expect(pool.acquire()).resolves.toBe(first);
    expect(driver.connectCount).toBe(1);
  });

  it.each([0, -5, Number.NaN, 2 ** 31, Infinity])("refuses pool.acquireTimeoutMs %d", (acquireTimeoutMs) => {
    expect(() => makePool(undefined, { acquireTimeoutMs })).toThrow(
      `pool.acquireTimeoutMs must be a whole number from 1 to 2147483647; received ${String(acquireTimeoutMs)}`,
    );
  });
});

describe("ConnectionPool: a bounded wait for a busy pool", () => {
  it("fails a queued acquire after pool.acquireTimeoutMs with a clear TIMEOUT", async () => {
    const { pool } = makePool(undefined, { max: 1, acquireTimeoutMs: 30 });
    await pool.acquire();
    const started = Date.now();

    const error = await settlement(pool.acquire());

    expect(Date.now() - started).toBeLessThan(1000);
    expect(error).toBeInstanceOf(CfHanaError);
    expect(error).toMatchObject({
      code: "TIMEOUT",
      message:
        "Timed out after 30ms waiting for a free pooled connection (pool.max 1, all in use). " +
        "Inside client.transaction(), run statements through tx.query()/tx.execute(): " +
        "a client call there needs a second connection.",
    });
  });

  it("waits as long as the caller's statement timeout when no acquire timeout is set", async () => {
    const { pool } = makePool({ queryTimeoutMs: 60_000 }, { max: 1 });
    await pool.acquire();
    const started = Date.now();

    await expect(pool.acquire(25)).rejects.toThrow(/^Timed out after 25ms waiting for a free pooled connection/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("waits as long as the configured query timeout otherwise", async () => {
    const { pool } = makePool({ queryTimeoutMs: 25 }, { max: 1 });
    await pool.acquire();

    await expect(pool.acquire()).rejects.toThrow(/^Timed out after 25ms waiting for a free pooled connection/);
  });

  it("lets an explicit acquire timeout win over the caller's statement timeout", async () => {
    const { pool } = makePool(undefined, { max: 1, acquireTimeoutMs: 25 });
    await pool.acquire();

    await expect(pool.acquire(60_000)).rejects.toThrow(/^Timed out after 25ms waiting/);
  });

  it("drops a timed-out waiter from the queue, so the next release goes back to idle", async () => {
    const { pool } = makePool(undefined, { max: 1, acquireTimeoutMs: 20 });
    const first = await pool.acquire();
    await expect(pool.acquire()).rejects.toMatchObject({ code: "TIMEOUT" });

    pool.release(first);

    expect(pool.available).toBe(1);
    await expect(pool.acquire()).resolves.toBe(first);
  });

  it("serves a waiter that a release reaches before its timeout", async () => {
    const { pool } = makePool(undefined, { max: 1, acquireTimeoutMs: 1000 });
    const first = await pool.acquire();
    const pending = pool.acquire();

    pool.release(first);

    await expect(pending).resolves.toBe(first);
  });

  it("rejects a waiter at once when the pool drains, not when its timeout runs out", async () => {
    const { pool } = makePool(undefined, { max: 1, acquireTimeoutMs: 60_000 });
    await pool.acquire();
    const waiting = settlement(pool.acquire());
    const started = Date.now();

    await pool.drain();

    await expect(waiting).resolves.toMatchObject({ code: "POOL_CLOSED" });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("ConnectionPool: secrets", () => {
  it("keeps the database password, certificate and SAP login out of inspect and JSON output", async () => {
    const { pool } = makePool({
      password: "db-password-value",
      certificate: "certificate-body-value",
      user: "DB_TECHNICAL_USER",
      sapCredentials: { email: "sap-user@example.com", password: "sap-password-value" },
    });
    const busy = await pool.acquire();
    const idle = await pool.acquire();
    pool.release(idle);

    const dumps = [
      inspect(pool),
      inspect(pool, { depth: null, showHidden: true }),
      JSON.stringify(pool),
      JSON.stringify(busy),
      inspect(busy, { depth: null, showHidden: true }),
    ];
    for (const dump of dumps) {
      for (const secret of [
        "db-password-value",
        "certificate-body-value",
        "DB_TECHNICAL_USER",
        "sap-user@example.com",
        "sap-password-value",
      ]) {
        expect(dump).not.toContain(secret);
      }
    }
  });
});
