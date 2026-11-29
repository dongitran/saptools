import { createServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";
import { performance } from "node:perf_hooks";

import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { wsTransportFactory } from "../../src/cdp/wsTransport.js";
import { CfInspectorError } from "../../src/types.js";

interface HangingTcp {
  readonly port: number;
  close(): Promise<void>;
}

async function startHangingTcpServer(): Promise<HangingTcp> {
  // Accepts the TCP connection but never sends an HTTP response, so the WS
  // handshake will hang indefinitely without a client-side timeout.
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("test server did not bind to a TCP address");
  }
  return {
    port: address.port,
    close: async () => {
      // server.close() waits for in-flight sockets to drain. Force-destroy
      // them so the test does not hang on lingering connections.
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

describe("wsTransportFactory connect timeout", () => {
  it("rejects with INSPECTOR_CONNECTION_FAILED when the handshake exceeds connectTimeoutMs", async () => {
    const tcp = await startHangingTcpServer();
    try {
      await expect(
        wsTransportFactory(`ws://127.0.0.1:${tcp.port.toString()}`, { connectTimeoutMs: 50 }),
      ).rejects.toMatchObject({
        code: "INSPECTOR_CONNECTION_FAILED",
        message: expect.stringContaining("timed out after 50ms"),
      });
    } finally {
      await tcp.close();
    }
  });

  it("rejects with INSPECTOR_CONNECTION_FAILED when the URL is unreachable", async () => {
    // 127.0.0.1:1 is reserved (tcpmux); kernel either rejects or refuses the
    // connection synchronously. Either way the WS client raises an error,
    // which we wrap with our error code.
    await expect(
      wsTransportFactory("ws://127.0.0.1:1", { connectTimeoutMs: 200 }),
    ).rejects.toBeInstanceOf(CfInspectorError);
  });
});

/** A WebSocket server that stops reading once connected, so it never answers a close frame. */
async function startUnresponsiveWsServer(): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (_socket, request) => {
    request.socket.pause();
  });
  await new Promise<void>((resolve) => {
    server.once("listening", () => {
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port.toString()}/unresponsive`,
    close: async () => {
      for (const client of server.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

describe("wsTransportFactory close", () => {
  it("drops the connection soon after close() when the inspector never answers the close frame", async () => {
    const server = await startUnresponsiveWsServer();
    try {
      const transport = await wsTransportFactory(server.url, { connectTimeoutMs: 2_000 });
      const closed = new Promise<void>((resolve) => {
        transport.on("close", () => {
          resolve();
        });
      });
      const started = performance.now();
      transport.close();
      await closed;
      // ws on its own would wait 30 s for the answer and keep the process alive.
      expect(performance.now() - started).toBeLessThan(3_000);
    } finally {
      await server.close();
    }
  }, 10_000);
});
