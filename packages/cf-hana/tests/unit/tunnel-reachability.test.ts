import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { allocateLocalPort } from "../../src/tunnel/process.js";
import { probeTlsEndpoint } from "../../src/tunnel/reachability.js";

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

describe("probeTlsEndpoint", () => {
  it("resolves false when nothing listens on the port", async () => {
    const port = await allocateLocalPort();

    await expect(probeTlsEndpoint("127.0.0.1", port, "", 2_000)).resolves.toBe(false);
  });

  it("resolves false when an endpoint accepts TCP but never answers the TLS handshake", async () => {
    // What a TCP-intercepting proxy looks like: the socket opens, TLS never completes.
    const silent = createServer((socket) => {
      sockets.push(socket);
    });
    const port = await listen(silent);
    const started = Date.now();

    await expect(probeTlsEndpoint("127.0.0.1", port, "", 300)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("resolves false when an endpoint answers with something that is not TLS", async () => {
    const plain = createServer((socket) => {
      sockets.push(socket);
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
    const port = await listen(plain);

    await expect(probeTlsEndpoint("127.0.0.1", port, "", 2_000)).resolves.toBe(false);
  });
});
