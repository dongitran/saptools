import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import { evaluateGlobal } from "../../src/inspector/runtime.js";
import { connectInspector } from "../../src/inspector/session.js";

interface CdpRequest {
  readonly id: number;
  readonly method: string;
  readonly params?: { readonly message?: string };
}

interface ExitingInspector {
  readonly port: number;
  /** Methods the worker received, in order. */
  readonly workerMethods: string[];
  readonly close: () => Promise<void>;
}

interface ExitTrigger {
  readonly method: string;
  readonly inWorker: boolean;
  /** Answer the request, without reporting any worker, before exiting. */
  readonly answerFirst?: boolean;
}

/**
 * An inspector whose process exits when it receives `exitOn`, sent to the main
 * isolate or to its one worker. As Node does, it then reports
 * NodeRuntime.waitingForDisconnect only to a client that asked before, and
 * the request that made it exit is never answered unless `answerFirst`.
 */
async function startExitingInspector(exitOn: ExitTrigger): Promise<ExitingInspector> {
  const workerMethods: string[] = [];
  const server: Server = createServer((_req, res) => {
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
    let notifyOnExit = false;
    let exited = false;
    const exit = (): void => {
      exited = true;
      if (notifyOnExit) {
        socket.send(JSON.stringify({ method: "NodeRuntime.waitingForDisconnect", params: {} }));
      }
    };
    socket.on("message", (data: Buffer) => {
      const request = JSON.parse(data.toString("utf8")) as CdpRequest;
      if (request.method === "NodeRuntime.notifyWhenWaitingForDisconnect" && !exited) {
        notifyOnExit = true;
      }
      if (request.method === "NodeWorker.sendMessageToWorker") {
        const inner = JSON.parse(request.params?.message ?? "{}") as CdpRequest;
        workerMethods.push(inner.method);
        socket.send(JSON.stringify({ id: request.id, result: {} }));
        if (exitOn.inWorker && inner.method === exitOn.method && !exited) {
          exit();
          return;
        }
        socket.send(JSON.stringify({
          method: "NodeWorker.receivedMessageFromWorker",
          params: { sessionId: "w1", message: JSON.stringify({ id: inner.id, result: {} }) },
        }));
        return;
      }
      if (!exitOn.inWorker && request.method === exitOn.method && !exited) {
        if (exitOn.answerFirst === true) {
          socket.send(JSON.stringify({ id: request.id, result: {} }));
        }
        exit();
        return;
      }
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

describe("a target that exits while a connection waits on it", () => {
  let inspector: ExitingInspector | undefined;

  afterEach(async () => {
    await inspector?.close();
    inspector = undefined;
  });

  it("lets the process go when it exits while a pinned worker is being attached", async () => {
    inspector = await startExitingInspector({ method: "Debugger.enable", inWorker: true });

    await expect(connectInspector({ port: inspector.port, workerId: "1" })).rejects.toMatchObject({
      code: "INSPECTOR_CONNECTION_FAILED",
      message: expect.stringContaining("target process is exiting"),
    });
    // The worker may already be running code, so it is released first.
    expect(inspector.workerMethods).toEqual(expect.arrayContaining(["Debugger.setSkipAllPauses", "Debugger.resume"]));
  });

  it("reports the exit when the target exits before the pinned worker is found", async () => {
    inspector = await startExitingInspector({ method: "NodeWorker.enable", inWorker: false, answerFirst: true });

    await expect(connectInspector({ port: inspector.port, workerId: "1" })).rejects.toMatchObject({
      code: "INSPECTOR_CONNECTION_FAILED",
      message: expect.stringContaining("target process is exiting"),
    });
  });

  it("lets the process go when a global evaluation makes it exit", async () => {
    inspector = await startExitingInspector({ method: "Runtime.evaluate", inWorker: false });
    const session = await connectInspector({ port: inspector.port, enableDomains: false });
    try {
      await expect(evaluateGlobal(session, "process.exit(0)")).rejects.toMatchObject({
        code: "INSPECTOR_CONNECTION_FAILED",
        message: expect.stringContaining("target process is exiting"),
      });
    } finally {
      await session.dispose();
    }
  });
});
