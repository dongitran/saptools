import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import {
  discoverInspectorTargets,
  fetchInspectorVersion,
  startInspectorKeepalive,
} from "../../src/inspector/discovery.js";

interface RouteResponse {
  readonly statusCode?: number;
  readonly body: string;
}

interface TestEndpoint {
  readonly host: string;
  readonly port: number;
}

function jsonResponse(value: unknown): RouteResponse {
  return { body: JSON.stringify(value) };
}

async function listenServer(server: Server): Promise<TestEndpoint> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("test server did not bind to a TCP address");
  }
  return { host: "127.0.0.1", port: address.port };
}

async function withServer(
  routes: Readonly<Record<string, RouteResponse>>,
  run: (endpoint: TestEndpoint) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const route = routes[req.url ?? ""];
    if (route === undefined) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(route.statusCode ?? 200, { "content-type": "application/json" });
    res.end(route.body);
  });
  try {
    await run(await listenServer(server));
  } finally {
    await closeServer(server);
  }
}

async function withHangingServer(run: (endpoint: TestEndpoint) => Promise<void>): Promise<void> {
  const server = createServer(() => {
    // Leave the response open so the client-side timeout path is exercised.
  });
  try {
    await run(await listenServer(server));
  } finally {
    await closeServer(server);
  }
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err === undefined) {
        resolve();
        return;
      }
      reject(err);
    });
  });
}

async function reserveClosedPort(): Promise<number> {
  const server = createServer();
  const { port } = await listenServer(server);
  await closeServer(server);
  return port;
}

describe("discoverInspectorTargets", () => {
  it("maps valid inspector targets and preserves optional URLs", async () => {
    await withServer(
      {
        "/json/list": jsonResponse([
          {
            description: "runtime process",
            devtoolsFrontendUrl: "/devtools/inspector.html?ws=127.0.0.1",
            faviconUrl: "https://example.test/icon.png",
            id: "target-1",
            title: "worker",
            type: "node",
            url: "file:///workspace/app.js",
            webSocketDebuggerUrl: "ws://127.0.0.1:9229/session-1",
          },
        ]),
      },
      async ({ host, port }) => {
        const targets = await discoverInspectorTargets(host, port, 500);
        expect(targets).toHaveLength(1);
        expect(targets[0]).toEqual({
          description: "runtime process",
          devtoolsFrontendUrl: "/devtools/inspector.html?ws=127.0.0.1",
          faviconUrl: "https://example.test/icon.png",
          id: "target-1",
          title: "worker",
          type: "node",
          url: "file:///workspace/app.js",
          webSocketDebuggerUrl: "ws://127.0.0.1:9229/session-1",
        });
      },
    );
  });

  it("rejects an empty target list with the discovery error code", async () => {
    await withServer(
      { "/json/list": jsonResponse([]) },
      async ({ host, port }) => {
        await expect(discoverInspectorTargets(host, port, 500)).rejects.toMatchObject({
          code: "INSPECTOR_DISCOVERY_FAILED",
          message: expect.stringContaining("No inspector targets returned"),
        });
      },
    );
  });

  it("rejects non-object target entries", async () => {
    await withServer(
      { "/json/list": jsonResponse(["target-id"]) },
      async ({ host, port }) => {
        await expect(discoverInspectorTargets(host, port, 500)).rejects.toMatchObject({
          code: "INSPECTOR_DISCOVERY_FAILED",
          message: expect.stringContaining("Inspector target is not an object"),
        });
      },
    );
  });

  it("rejects targets that omit the websocket debugger URL", async () => {
    await withServer(
      { "/json/list": jsonResponse([{ id: "target-1", type: "node" }]) },
      async ({ host, port }) => {
        await expect(discoverInspectorTargets(host, port, 500)).rejects.toMatchObject({
          code: "INSPECTOR_DISCOVERY_FAILED",
          message: expect.stringContaining("missing webSocketDebuggerUrl"),
        });
      },
    );
  });

  it("defaults missing non-required target strings to empty strings", async () => {
    await withServer(
      { "/json/list": jsonResponse([{ webSocketDebuggerUrl: "ws://127.0.0.1:9229/session-1" }]) },
      async ({ host, port }) => {
        const targets = await discoverInspectorTargets(host, port, 500);
        expect(targets[0]).toEqual({
          description: "",
          id: "",
          title: "",
          type: "",
          url: "",
          webSocketDebuggerUrl: "ws://127.0.0.1:9229/session-1",
        });
      },
    );
  });

  it("reports an actionable stale or closed port error", async () => {
    const port = await reserveClosedPort();
    await expect(discoverInspectorTargets("127.0.0.1", port, 500)).rejects.toMatchObject({
      code: "INSPECTOR_DISCOVERY_FAILED",
      message: expect.stringMatching(/Cannot reach Node inspector discovery.*\/json\/list/),
      detail: expect.stringContaining("ECONNREFUSED"),
    });
  });
});

describe("startInspectorKeepalive", () => {
  it("fails after the configured number of consecutive probe failures", async () => {
    const probe = vi.fn(async (): Promise<void> => {
      throw new Error("half-open");
    });
    const keepalive = startInspectorKeepalive("127.0.0.1", 9229, {
      intervalMs: 1,
      failureThreshold: 3,
      probe,
    });
    await expect(keepalive.failure).rejects.toMatchObject({
      code: "INSPECTOR_CONNECTION_FAILED",
      message: expect.stringMatching(/3 consecutive keepalive probes.*no longer round-tripping/i),
    });
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("resets the consecutive failure count after a successful probe", async () => {
    let call = 0;
    const probe = vi.fn(async (): Promise<void> => {
      call += 1;
      if (call % 3 !== 0) {
        throw new Error("transient");
      }
    });
    const keepalive = startInspectorKeepalive("127.0.0.1", 9229, {
      intervalMs: 1,
      failureThreshold: 3,
      probe,
    });
    await vi.waitFor(() => {
      expect(probe.mock.calls.length).toBeGreaterThanOrEqual(6);
    });
    keepalive.cancel();
  });

  it("raises no unhandled rejection when nobody awaits its failure", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const probe = vi.fn(async (): Promise<void> => {
        throw new Error("half-open");
      });
      startInspectorKeepalive("127.0.0.1", 9229, { intervalMs: 1, failureThreshold: 1, probe });
      await vi.waitFor(() => {
        expect(probe).toHaveBeenCalledOnce();
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("inspector port validation", () => {
  it.each([0, 70_000, 1.5])("rejects port %s with a coded error instead of retrying", async (port) => {
    await expect(discoverInspectorTargets("127.0.0.1", port, 1_000)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("65535"),
    });
    await expect(fetchInspectorVersion("127.0.0.1", port, 1_000)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it.each(["", "a b", "[::1", "host/x"])("rejects host %j with a coded error instead of retrying", async (host) => {
    const started = performance.now();
    await expect(discoverInspectorTargets(host, 9229, 5_000)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("host") as unknown,
    });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("reaches an IPv6 address written without brackets", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "node.js/v24.0.0", "Protocol-Version": "1.3" }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "::1", resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      await expect(fetchInspectorVersion("::1", port, 2_000)).resolves.toEqual({
        browser: "node.js/v24.0.0",
        protocolVersion: "1.3",
      });
    } finally {
      await closeServer(server);
    }
  });
});

describe("fetchInspectorVersion", () => {
  it("reads the canonical version fields", async () => {
    await withServer(
      {
        "/json/version": jsonResponse({
          Browser: "node.js/v20.0.0",
          "Protocol-Version": "1.3",
        }),
      },
      async ({ host, port }) => {
        await expect(fetchInspectorVersion(host, port, 500)).resolves.toEqual({
          browser: "node.js/v20.0.0",
          protocolVersion: "1.3",
        });
      },
    );
  });

  it("accepts lowercase and camelCase version fields", async () => {
    await withServer(
      {
        "/json/version": jsonResponse({
          browser: "runtime/v1",
          protocolVersion: "1.2",
        }),
      },
      async ({ host, port }) => {
        await expect(fetchInspectorVersion(host, port, 500)).resolves.toEqual({
          browser: "runtime/v1",
          protocolVersion: "1.2",
        });
      },
    );
  });

  it("rejects version responses without required fields", async () => {
    await withServer(
      { "/json/version": jsonResponse({ Browser: "runtime/v1" }) },
      async ({ host, port }) => {
        await expect(fetchInspectorVersion(host, port, 500)).rejects.toMatchObject({
          code: "INSPECTOR_DISCOVERY_FAILED",
          message: expect.stringContaining("Unexpected /json/version response"),
        });
      },
    );
  });

  it("rejects non-object version responses", async () => {
    await withServer(
      { "/json/version": jsonResponse("runtime/v1") },
      async ({ host, port }) => {
        await expect(fetchInspectorVersion(host, port, 500)).rejects.toMatchObject({
          code: "INSPECTOR_DISCOVERY_FAILED",
          message: expect.stringContaining("Unexpected /json/version response"),
        });
      },
    );
  });

  it("rejects malformed JSON with the discovery error code", async () => {
    const startedAt = performance.now();
    await withServer(
      { "/json/version": { body: "{" } },
      async ({ host, port }) => {
        await expect(fetchInspectorVersion(host, port, 500)).rejects.toMatchObject({
          code: "INSPECTOR_DISCOVERY_FAILED",
          message: expect.stringContaining("Failed to parse inspector discovery response"),
        });
      },
    );
    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  it("wraps request failures with the discovery error code", async () => {
    const port = await reserveClosedPort();
    await expect(fetchInspectorVersion("127.0.0.1", port, 500)).rejects.toMatchObject({
      code: "INSPECTOR_DISCOVERY_FAILED",
      message: expect.stringMatching(/Cannot reach Node inspector discovery.*\/json\/version/),
      detail: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it("rejects stalled responses after the configured timeout", async () => {
    await withHangingServer(async ({ host, port }) => {
      await expect(fetchInspectorVersion(host, port, 20)).rejects.toMatchObject({
        code: "INSPECTOR_DISCOVERY_FAILED",
        message: expect.stringContaining("timed out after 20ms"),
      });
    });
  });
});
