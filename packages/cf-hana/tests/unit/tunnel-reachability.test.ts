// cspell:words addext keyout paramgen pkeyopt
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import type { TLSSocket } from "node:tls";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { allocateLocalPort } from "../../src/tunnel/process.js";
import { probeTlsEndpoint, probeTunnelTls } from "../../src/tunnel/reachability.js";
import type { ProbeSocketOptions } from "../../src/tunnel/reachability.js";

const servers: Server[] = [];
const sockets: Socket[] = [];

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

// Throwaway self-signed certificates for "localhost", generated per run; no key material is committed.
const opensslAvailable = spawnSync("openssl", ["version"]).status === 0;
const certDir = mkdtempSync(join(tmpdir(), "cf-hana-probe-certs-"));

function selfSignedLocalhost(name: string): { readonly key: string; readonly cert: string } {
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

describe("probeTlsEndpoint", () => {
  it("opens its socket exactly like the driver's direct attempt, leaving CA roots and SNI to hdb", async () => {
    const seen: ProbeSocketOptions[] = [];
    const port = await allocateLocalPort();

    await probeTlsEndpoint("db.example.internal", port, "binding-ca", 100, (options, _onSecure) => {
      seen.push({ ...options });
      throw new Error("not connecting in this test");
    });

    expect(seen).toEqual([
      { host: "db.example.internal", port, ca: "binding-ca", useTLS: true },
    ]);
  });

  it("resolves false instead of throwing when the socket cannot even be created", async () => {
    await expect(probeTlsEndpoint("localhost", -1, "", 100)).resolves.toBe(false);
  });

  it("resolves false when nothing listens on the port", async () => {
    const port = await allocateLocalPort();

    await expect(probeTlsEndpoint("localhost", port, "", 2_000)).resolves.toBe(false);
  });

  it("resolves false when an endpoint accepts TCP but never answers the TLS handshake", async () => {
    // What a TCP-intercepting proxy looks like: the socket opens, TLS never completes.
    const silent = createServer((socket) => {
      sockets.push(socket);
    });
    const port = await listen(silent);
    const started = Date.now();

    await expect(probeTlsEndpoint("localhost", port, "", 300)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("resolves false when an endpoint answers with something that is not TLS", async () => {
    const plain = createServer((socket) => {
      sockets.push(socket);
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
    const port = await listen(plain);

    await expect(probeTlsEndpoint("localhost", port, "", 2_000)).resolves.toBe(false);
  });

  describe.skipIf(!opensslAvailable)("against a real TLS server", () => {
    async function tlsServerWith(identity: { readonly key: string; readonly cert: string }): Promise<number> {
      const server = createTlsServer({ key: identity.key, cert: identity.cert }, (socket: TLSSocket) => {
        socket.on("error", () => {
          // The probe hangs up right after the handshake.
        });
        sockets.push(socket);
      });
      server.on("tlsClientError", () => {
        // A rejected client certificate check is the expected outcome of some tests.
      });
      return await listen(server);
    }

    it("resolves true once the handshake completes and verifies against the binding certificate", async () => {
      const server = selfSignedLocalhost("server");
      const port = await tlsServerWith(server);

      await expect(probeTlsEndpoint("localhost", port, server.cert, 2_000)).resolves.toBe(true);
    });

    it("resolves false when the server certificate does not verify against the binding certificate", async () => {
      const server = selfSignedLocalhost("server-b");
      const otherAuthority = selfSignedLocalhost("other");
      const port = await tlsServerWith(server);

      await expect(probeTlsEndpoint("localhost", port, otherAuthority.cert, 2_000)).resolves.toBe(false);
    });

    it("through a local forward, resolves true when the certificate names the host the forward leads to", async () => {
      const server = selfSignedLocalhost("forwarded");
      const port = await tlsServerWith(server);

      await expect(probeTunnelTls(port, "localhost", server.cert, 2_000)).resolves.toBe(true);
    });

    it("through a local forward, resolves false when the certificate does not name that host", async () => {
      const server = selfSignedLocalhost("forwarded-b");
      const port = await tlsServerWith(server);

      await expect(probeTunnelTls(port, "db.example.internal", server.cert, 2_000)).resolves.toBe(false);
    });
  });
});

describe("probeTunnelTls", () => {
  it("opens its socket to the local forward, sending the host it leads to as SNI and certificate name", async () => {
    const seen: ProbeSocketOptions[] = [];
    const port = await allocateLocalPort();

    await probeTunnelTls(port, "db.example.internal", "binding-ca", 100, (options, _onSecure) => {
      seen.push({ ...options });
      throw new Error("not connecting in this test");
    });

    expect(seen).toEqual([
      { host: "127.0.0.1", port, ca: "binding-ca", useTLS: true, servername: "db.example.internal" },
    ]);
  });

  it("resolves false when the forward accepts TCP but never answers the TLS handshake, like a hung tunnel", async () => {
    const hung = createServer((socket) => {
      sockets.push(socket);
    });
    const port = await listen(hung);
    const started = Date.now();

    await expect(probeTunnelTls(port, "db.example.internal", "", 300)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
