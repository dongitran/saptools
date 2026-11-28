import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import { connectInspectorGroup } from "../../src/inspector/session.js";

interface FakeInspector {
  readonly port: number;
  readonly close: () => Promise<void>;
}

interface CdpRequest {
  readonly id: number;
  readonly method: string;
}

/**
 * An inspector with one worker that ends while it is being attached: the
 * worker's first message is accepted, then the worker is reported detached
 * and its messages are never answered.
 */
async function startInspectorWithVanishingWorker(): Promise<FakeInspector> {
  const server: Server = createServer((req, res) => {
    if (req.url !== "/json/list") {
      res.writeHead(404).end();
      return;
    }
    const { port } = server.address() as AddressInfo;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{
      description: "node.js instance",
      id: "fake",
      title: "fake",
      type: "node",
      url: "file:///fake.js",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port.toString()}/fake`,
    }]));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket: WebSocket) => {
    let detached = false;
    socket.on("message", (data: Buffer) => {
      const request = JSON.parse(data.toString("utf8")) as CdpRequest;
      socket.send(JSON.stringify({ id: request.id, result: {} }));
      if (request.method === "NodeWorker.enable") {
        socket.send(JSON.stringify({
          method: "NodeWorker.attachedToWorker",
          params: {
            sessionId: "w1",
            workerInfo: { workerId: "1", type: "worker", title: "pool", url: "file:///pool.js" },
            waitingForDebugger: false,
          },
        }));
      }
      if (request.method === "NodeWorker.sendMessageToWorker" && !detached) {
        detached = true;
        socket.send(JSON.stringify({ method: "NodeWorker.detachedFromWorker", params: { sessionId: "w1" } }));
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: async (): Promise<void> => {
      for (const client of sockets.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        sockets.close(() => {
          server.close(() => {
            resolve();
          });
        });
      });
    },
  };
}

interface ExitDuringAttach extends FakeInspector {
  /** Methods sent to the worker before the connection closed. */
  readonly workerMethods: string[];
}

/**
 * An inspector whose main isolate exits while its one worker is still being
 * attached: the worker's Debugger.enable is never answered.
 */
async function startInspectorExitingDuringAttach(): Promise<ExitDuringAttach> {
  const workerMethods: string[] = [];
  const server: Server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{
      description: "node.js instance",
      id: "fake",
      title: "fake",
      type: "node",
      url: "file:///fake.js",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port.toString()}/fake`,
    }]));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket: WebSocket) => {
    socket.on("message", (data: Buffer) => {
      const request = JSON.parse(data.toString("utf8")) as CdpRequest & { readonly params?: { readonly message?: string } };
      socket.send(JSON.stringify({ id: request.id, result: {} }));
      if (request.method === "Runtime.enable") {
        socket.send(JSON.stringify({
          method: "Runtime.executionContextCreated",
          params: { context: { id: 1, auxData: { isDefault: true } } },
        }));
      }
      if (request.method === "NodeWorker.enable") {
        socket.send(JSON.stringify({
          method: "NodeWorker.attachedToWorker",
          params: {
            sessionId: "w1",
            workerInfo: { workerId: "1", type: "worker", title: "pool", url: "file:///pool.js" },
            waitingForDebugger: false,
          },
        }));
      }
      if (request.method === "NodeWorker.sendMessageToWorker") {
        const inner = JSON.parse(request.params?.message ?? "{}") as CdpRequest;
        workerMethods.push(inner.method);
        if (inner.method === "Debugger.enable" && workerMethods.filter((method) => method === "Debugger.enable").length === 1) {
          socket.send(JSON.stringify({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 1 } }));
        }
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    workerMethods,
    close: async (): Promise<void> => {
      for (const client of sockets.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        sockets.close(() => {
          server.close(() => {
            resolve();
          });
        });
      });
    },
  };
}

describe("a session group", () => {
  it("releases a worker that is still being attached when the target exits", async () => {
    const exiting = await startInspectorExitingDuringAttach();
    try {
      await expect(connectInspectorGroup({ port: exiting.port })).rejects.toMatchObject({
        code: "INSPECTOR_CONNECTION_FAILED",
      });
      expect(exiting.workerMethods).toEqual(expect.arrayContaining(["Debugger.setSkipAllPauses", "Debugger.resume"]));
    } finally {
      await exiting.close();
    }
  });

  let inspector: FakeInspector | undefined;

  afterEach(async () => {
    await inspector?.close();
    inspector = undefined;
  });

  it("goes on without a worker that ends while it is being attached", async () => {
    inspector = await startInspectorWithVanishingWorker();
    const group = await connectInspectorGroup({ port: inspector.port });
    try {
      expect(group.list().map((session) => session.isolate)).toEqual([{ kind: "main" }]);
    } finally {
      await group.dispose();
    }
  });
});
