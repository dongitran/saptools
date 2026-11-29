import { createServer } from "node:http";
import type { Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import { connectInspector, connectInspectorGroup, discoverNodeWorkerTargets } from "../../src/inspector/session.js";

interface FakeInspector {
  readonly port: number;
  /** Resolves once the client closes the WebSocket it opened. */
  readonly socketClosed: Promise<void>;
  readonly connections: () => number;
  readonly close: () => Promise<void>;
}

interface CdpRequest {
  readonly id: number;
  readonly method: string;
}

type EnableBehaviour = "stream-forever" | "fail-and-stop-answering" | "answer-nothing";

/**
 * An inspector that answers everything at once except `Debugger.enable`. With
 * "stream-forever" it keeps streaming `Debugger.scriptParsed`, like a large
 * app over a slow tunnel, and never answers. With "fail-and-stop-answering" it
 * rejects the request and then answers nothing more. With "answer-nothing" it
 * accepts the WebSocket and never answers anything.
 */
async function startSlowEnableInspector(behaviour: EnableBehaviour = "stream-forever"): Promise<FakeInspector> {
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
  let connections = 0;
  let resolveClosed: () => void = () => undefined;
  const socketClosed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const timers = new Set<ReturnType<typeof setInterval>>();
  sockets.on("connection", (socket: WebSocket) => {
    connections += 1;
    socket.on("close", () => {
      resolveClosed();
    });
    let answering = behaviour !== "answer-nothing";
    socket.on("message", (data: Buffer) => {
      const request = JSON.parse(data.toString("utf8")) as CdpRequest;
      if (!answering) {
        return;
      }
      if (request.method === "Debugger.enable" && behaviour === "fail-and-stop-answering") {
        answering = false;
        socket.send(JSON.stringify({ id: request.id, error: { code: -32000, message: "enable failed" } }));
        return;
      }
      if (request.method !== "Debugger.enable") {
        socket.send(JSON.stringify({ id: request.id, result: {} }));
        return;
      }
      let scriptId = 0;
      const timer = setInterval(() => {
        scriptId += 1;
        socket.send(JSON.stringify({
          method: "Debugger.scriptParsed",
          params: { scriptId: scriptId.toString(), url: `file:///app/${scriptId.toString()}.js` },
        }));
      }, 20);
      timers.add(timer);
      socket.on("close", () => {
        clearInterval(timer);
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    socketClosed,
    connections: (): number => connections,
    close: async (): Promise<void> => {
      for (const timer of timers) {
        clearInterval(timer);
      }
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

describe("connecting with an abort signal", () => {
  let inspector: FakeInspector | undefined;

  afterEach(async () => {
    await inspector?.close();
    inspector = undefined;
  });

  it("stops connectInspector during a slow Debugger.enable and closes its socket", async () => {
    inspector = await startSlowEnableInspector();
    const controller = new AbortController();
    const connecting = connectInspector({ port: inspector.port, signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 150);
    const started = performance.now();
    await expect(connecting).rejects.toMatchObject({ code: "ABORTED" });
    expect(performance.now() - started).toBeLessThan(2_000);
    await inspector.socketClosed;
  });

  it("stops connectInspectorGroup during a slow Debugger.enable and closes its socket", async () => {
    inspector = await startSlowEnableInspector();
    const controller = new AbortController();
    const connecting = connectInspectorGroup({ port: inspector.port, signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 150);
    await expect(connecting).rejects.toMatchObject({ code: "ABORTED" });
    await inspector.socketClosed;
  });

  it("reports a failed setup at once instead of waiting on an inspector that stopped answering", async () => {
    for (const connect of [connectInspector, connectInspectorGroup]) {
      inspector = await startSlowEnableInspector("fail-and-stop-answering");
      const started = performance.now();
      await expect(connect({ port: inspector.port })).rejects.toMatchObject({ code: "CDP_REQUEST_FAILED" });
      expect(performance.now() - started).toBeLessThan(2_000);
      await inspector.socketClosed;
      await inspector.close();
      inspector = undefined;
    }
  });

  it.each([
    ["connectInspector", connectInspector],
    ["connectInspectorGroup", connectInspectorGroup],
  ] as const)("stops %s at once while /json/list never answers", async (_name, connect) => {
    const sockets = new Set<Socket>();
    const silent = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => {
      silent.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = silent.address() as AddressInfo;
      const controller = new AbortController();
      const connecting = connect({ port, signal: controller.signal });
      setTimeout(() => {
        controller.abort();
      }, 100);
      const started = performance.now();
      await expect(connecting).rejects.toMatchObject({ code: "ABORTED" });
      // Without the signal, discovery keeps retrying for the 5 s connect timeout.
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        silent.close(() => {
          resolve();
        });
      });
    }
  });

  it("does not open a connection once the signal has already aborted", async () => {
    inspector = await startSlowEnableInspector();
    const controller = new AbortController();
    controller.abort();
    await expect(connectInspector({ port: inspector.port, signal: controller.signal }))
      .rejects.toMatchObject({ code: "ABORTED" });
    await expect(connectInspectorGroup({ port: inspector.port, signal: controller.signal }))
      .rejects.toMatchObject({ code: "ABORTED" });
    expect(inspector.connections()).toBe(0);
  });

  it.each([
    ["connectInspector", connectInspector],
    ["connectInspectorGroup", connectInspectorGroup],
  ] as const)("stops %s at once while the WebSocket handshake never completes", async (_name, connect) => {
    // Answers /json/list, then takes the WebSocket upgrade and never answers it.
    const upgrades = new Set<Socket>();
    const hanging: Server = createServer((_req, res) => {
      const { port } = hanging.address() as AddressInfo;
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
    hanging.on("upgrade", (_req, socket: Socket) => {
      upgrades.add(socket);
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => {
      hanging.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = hanging.address() as AddressInfo;
      const controller = new AbortController();
      const connecting = connect({ port, signal: controller.signal });
      await vi.waitFor(() => {
        expect(upgrades.size).toBe(1);
      });
      const started = performance.now();
      controller.abort();
      // Without the signal, the handshake waits for its 5 s timeout.
      await expect(connecting).rejects.toMatchObject({ code: "ABORTED" });
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      for (const socket of upgrades) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        hanging.close(() => {
          resolve();
        });
      });
    }
  });

  it("stops the worker discovery of a raw target while the inspector never answers", async () => {
    inspector = await startSlowEnableInspector("answer-nothing");
    const controller = new AbortController();
    const discovering = discoverNodeWorkerTargets({
      description: "node.js instance",
      id: "fake",
      title: "fake",
      type: "node",
      url: "file:///fake.js",
      webSocketDebuggerUrl: `ws://127.0.0.1:${inspector.port.toString()}/fake`,
    }, undefined, controller.signal);
    setTimeout(() => {
      controller.abort();
    }, 150);
    const started = performance.now();
    // Without the signal, NodeWorker.enable waits for the 60 s request timeout.
    await expect(discovering).rejects.toMatchObject({ code: "ABORTED" });
    expect(performance.now() - started).toBeLessThan(1_000);
    await inspector.socketClosed;
  });
});
