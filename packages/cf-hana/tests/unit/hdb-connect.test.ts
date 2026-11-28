// cspell:words addext keyout paramgen pkeyopt
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import type { TLSSocket } from "node:tls";

import { createClient } from "hdb";
import type { HdbClientOptions } from "hdb";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { createHdbDriver } from "../../src/driver/hdb.js";
import type { DriverConnectParams } from "../../src/driver/types.js";
import { CfHanaError } from "../../src/errors.js";
import { isConnectivityFailure } from "../../src/tunnel/classifier.js";
import { allocateLocalPort } from "../../src/tunnel/process.js";

interface Identity {
  readonly key: string;
  readonly cert: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

const servers: Server[] = [];
const sockets: Socket[] = [];

function deferred<T>(): Deferred<T> {
  const settle: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => {
    settle.resolve = resolve;
  });
  return {
    promise,
    resolve: (value) => {
      settle.resolve?.(value);
    },
  };
}

async function listen(server: Server): Promise<number> {
  servers.push(server);
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  await Promise.all(
    servers.splice(0).map(async (server) => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }),
  );
});

/** The driver's connect parameters for a local endpoint whose certificate names "localhost". */
function localParams(port: number, certificate: string, connectTimeoutMs: number): DriverConnectParams {
  return {
    host: "127.0.0.1",
    port,
    servername: "localhost",
    user: "DB_USER",
    password: "db-password",
    schema: "APP_SCHEMA",
    certificate,
    connectTimeoutMs,
  };
}

describe("the hdb driver's connect failures, from real sockets", () => {
  it("reports a refused connection as a connectivity failure", async () => {
    const port = await allocateLocalPort();

    const error: unknown = await createHdbDriver()
      .connect(localParams(port, "", 2_000))
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "CONNECTION", message: expect.stringContaining("connect ECONNREFUSED") });
    expect(isConnectivityFailure(error)).toBe(true);
  });

  it("reports a server that closes the socket before the TLS handshake as a connectivity failure", async () => {
    const closing = createServer((socket) => {
      sockets.push(socket);
      socket.end();
    });
    const port = await listen(closing);

    const error: unknown = await createHdbDriver()
      .connect(localParams(port, "", 2_000))
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: "CONNECTION",
      message: expect.stringContaining("Client network socket disconnected before secure TLS connection was established"),
    });
    expect(isConnectivityFailure(error)).toBe(true);
  });
});

// Throwaway self-signed certificates for "localhost", generated per run; no key material is committed.
const opensslAvailable = spawnSync("openssl", ["version"]).status === 0;
const certDir = mkdtempSync(join(tmpdir(), "cf-hana-connect-certs-"));

function selfSignedLocalhost(name: string): Identity {
  const keyPath = join(certDir, `${name}.key`);
  const certPath = join(certDir, `${name}.crt`);
  const generated = spawnSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost",
  ]);
  if (generated.status !== 0) {
    throw new Error(`openssl failed: ${generated.stderr.toString()}`);
  }
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") };
}

afterAll(() => {
  rmSync(certDir, { recursive: true, force: true });
});

/**
 * A TLS endpoint that completes the handshake and then never answers, like a
 * HANA server too busy to reply to hdb's first request. `onRequest` runs once
 * that request arrives, which is when hdb's initialization timer is running.
 */
function silentHanaServer(identity: Identity, onRequest: () => void = () => undefined): Server {
  const server = createTlsServer({ key: identity.key, cert: identity.cert }, (socket: TLSSocket) => {
    sockets.push(socket);
    socket.on("error", () => {
      // The client gives up and hangs up.
    });
    socket.once("data", onRequest);
  });
  server.on("tlsClientError", () => {
    // A client that gives up mid-handshake is expected here.
  });
  return server;
}

describe.skipIf(!opensslAvailable)("the hdb driver against a TLS endpoint that never answers hdb", () => {
  // The deterministic form of a busy server: hdb's own timer, set to 1 ms, gives up on the reply.
  it("does not count a host that completed the TLS handshake but sent no initialization reply", async () => {
    const identity = selfSignedLocalhost("silent");
    const port = await listen(silentHanaServer(identity));
    const options: HdbClientOptions = {
      host: "127.0.0.1",
      port,
      servername: "localhost",
      user: "DB_USER",
      password: "db-password",
      ca: identity.cert,
      useTLS: true,
      initializationTimeout: 1,
    };

    const cause = await new Promise<Error | null>((resolve) => {
      createClient(options).connect(resolve);
    });

    expect(cause).toMatchObject({
      code: "EHDBOPENCONN",
      message: expect.stringContaining("No initialization reply received within 0 sec"),
    });
    const driverError = new CfHanaError("CONNECTION", `Failed to connect to HANA: ${cause?.message ?? ""}`, {
      cause,
    });
    expect(isConnectivityFailure(driverError)).toBe(false);
  });

  it("waits the whole connect timeout for the initialization reply, past hdb's own 5 seconds", async () => {
    const identity = selfSignedLocalhost("slow");
    const requested = deferred<undefined>();
    const port = await listen(
      silentHanaServer(identity, () => {
        requested.resolve(undefined);
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const connecting = createHdbDriver().connect(localParams(port, identity.cert, 60_000));
    let outcome: unknown;
    connecting.catch((error: unknown) => {
      outcome = error;
    });

    await requested.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(55_000);

    expect(outcome).toMatchObject({ code: "TIMEOUT", message: "HANA connection timed out after 60000ms" });
  });

  // Held back for a second first, the handshake leaves hdb's timer due after the connect timeout.
  it("leaves no hdb timer running once the connect timeout gave up after the TLS handshake", async () => {
    const identity = selfSignedLocalhost("held");
    const requested = deferred<undefined>();
    const tls = silentHanaServer(identity, () => {
      requested.resolve(undefined);
    });
    const accepted = deferred<Socket>();
    const port = await listen(
      createServer({ pauseOnConnect: true }, (socket) => {
        sockets.push(socket);
        accepted.resolve(socket);
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const connecting = createHdbDriver().connect(localParams(port, identity.cert, 60_000));
    let outcome: unknown;
    connecting.catch((error: unknown) => {
      outcome = error;
    });

    const socket = await accepted.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    tls.emit("connection", socket);
    await requested.promise;
    await vi.advanceTimersByTimeAsync(59_000);
    expect(outcome).toMatchObject({ code: "TIMEOUT", message: "HANA connection timed out after 60000ms" });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(vi.getTimerCount()).toBe(0);
  });
});
