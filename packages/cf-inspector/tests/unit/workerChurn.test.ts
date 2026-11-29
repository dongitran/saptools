import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import { connectInspectorGroup } from "../../src/inspector/session.js";

interface CdpRequest {
  readonly id: number;
  readonly method: string;
  readonly params?: { readonly sessionId?: string; readonly message?: string };
}

interface ChurningInspector {
  readonly port: number;
  /** Reports a new worker, as Node does once NodeWorker is enabled. */
  readonly attach: (sessionId: string) => void;
  /** Reports a worker ended. */
  readonly detach: (sessionId: string) => void;
  /** How many messages the client sent to a worker. */
  readonly messagesTo: (sessionId: string) => number;
  readonly close: () => Promise<void>;
}

/**
 * An inspector whose workers the test starts and ends, answering everything.
 * `existing` workers are reported once a client enables NodeWorker, as Node
 * reports the workers already running.
 */
async function startChurningInspector(existing: readonly string[] = []): Promise<ChurningInspector> {
  const sent = new Map<string, number>();
  let client: WebSocket | undefined;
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
    client = socket;
    socket.on("message", (data: Buffer) => {
      const request = JSON.parse(data.toString("utf8")) as CdpRequest;
      if (request.method === "NodeWorker.enable") {
        for (const sessionId of existing) {
          socket.send(JSON.stringify(attachedEvent(sessionId)));
        }
      }
      socket.send(JSON.stringify({ id: request.id, result: {} }));
      const sessionId = request.params?.sessionId;
      if (request.method !== "NodeWorker.sendMessageToWorker" || sessionId === undefined) {
        return;
      }
      sent.set(sessionId, (sent.get(sessionId) ?? 0) + 1);
      const inner = JSON.parse(request.params?.message ?? "{}") as CdpRequest;
      socket.send(JSON.stringify({
        method: "NodeWorker.receivedMessageFromWorker",
        params: { sessionId, message: JSON.stringify({ id: inner.id, result: {} }) },
      }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    attach: (sessionId): void => {
      client?.send(JSON.stringify(attachedEvent(sessionId)));
    },
    detach: (sessionId): void => {
      client?.send(JSON.stringify({ method: "NodeWorker.detachedFromWorker", params: { sessionId } }));
    },
    messagesTo: (sessionId): number => sent.get(sessionId) ?? 0,
    close: async (): Promise<void> => {
      for (const socket of sockets.clients) {
        socket.terminate();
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

function attachedEvent(sessionId: string): unknown {
  return {
    method: "NodeWorker.attachedToWorker",
    params: {
      sessionId,
      workerInfo: { workerId: sessionId, type: "worker", title: "pool", url: "file:///pool.js" },
      waitingForDebugger: false,
    },
  };
}

/** Starts and ends `count` workers one after another, each once it is attached. */
async function recycleWorkers(inspector: ChurningInspector, count: number): Promise<void> {
  for (let index = 1; index <= count; index += 1) {
    const sessionId = `w${index.toString()}`;
    inspector.attach(sessionId);
    await vi.waitFor(() => {
      expect(inspector.messagesTo(sessionId)).toBeGreaterThan(0);
    });
    inspector.detach(sessionId);
  }
}

describe("a session group on a pool that recycles its workers", () => {
  let inspector: ChurningInspector | undefined;

  afterEach(async () => {
    await inspector?.close();
    inspector = undefined;
  });

  it("stops attaching new workers once they end faster than it attaches to them safely", async () => {
    inspector = await startChurningInspector();
    const churn: number[] = [];
    const group = await connectInspectorGroup({
      port: inspector.port,
      onWorkerChurn: (endedWorkers) => {
        churn.push(endedWorkers);
      },
    });
    try {
      // Node can abort a process whose workers end within moments of a
      // debugger setting them up; the guard caps how many it sets up.
      await recycleWorkers(inspector, 10);
      await vi.waitFor(() => {
        expect(churn).toEqual([10]);
      });
      inspector.attach("w11");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });
      expect(inspector.messagesTo("w11")).toBe(0);
      expect(group.list().map((session) => session.isolate?.kind)).toEqual(["main"]);
    } finally {
      await group.dispose();
    }
  });

  it("keeps attaching workers that end at an ordinary pace", async () => {
    inspector = await startChurningInspector();
    const churn: number[] = [];
    const group = await connectInspectorGroup({
      port: inspector.port,
      onWorkerChurn: (endedWorkers) => {
        churn.push(endedWorkers);
      },
    });
    try {
      await recycleWorkers(inspector, 5);
      inspector.attach("w6");
      await vi.waitFor(() => {
        expect(inspector?.messagesTo("w6")).toBeGreaterThan(0);
      });
      expect(churn).toEqual([]);
    } finally {
      await group.dispose();
    }
  });

  it("does not count the workers that were running when it connected", async () => {
    const pool = Array.from({ length: 12 }, (_, index) => `w${(index + 1).toString()}`);
    inspector = await startChurningInspector(pool);
    const churn: number[] = [];
    const group = await connectInspectorGroup({
      port: inspector.port,
      onWorkerChurn: (endedWorkers) => {
        churn.push(endedWorkers);
      },
    });
    try {
      // Old workers of a large pool end at any moment, also right after the
      // group set them up on connecting.
      for (const sessionId of pool) {
        inspector.detach(sessionId);
      }
      inspector.attach("w13");
      await vi.waitFor(() => {
        expect(group.list().map((session) => session.isolate?.kind)).toEqual(["main", "worker"]);
      });
      expect(churn).toEqual([]);
      expect(group.workersLeftAlone).toBe(false);
    } finally {
      await group.dispose();
    }
  });

  it("does not count workers that outlived their setup, even when many end at once", async () => {
    inspector = await startChurningInspector();
    const churn: number[] = [];
    const group = await connectInspectorGroup({
      port: inspector.port,
      onWorkerChurn: (endedWorkers) => {
        churn.push(endedWorkers);
      },
    });
    try {
      const pool = Array.from({ length: 12 }, (_, index) => `w${(index + 1).toString()}`);
      for (const sessionId of pool) {
        inspector.attach(sessionId);
      }
      await vi.waitFor(() => {
        expect(group.list()).toHaveLength(13);
      });
      // Past the moments after setup in which an end can abort the process.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 400);
      });
      for (const sessionId of pool) {
        inspector.detach(sessionId);
      }
      inspector.attach("w13");
      await vi.waitFor(() => {
        expect(group.list().map((session) => session.isolate?.kind)).toEqual(["main", "worker"]);
      });
      expect(churn).toEqual([]);
    } finally {
      await group.dispose();
    }
  });
});
