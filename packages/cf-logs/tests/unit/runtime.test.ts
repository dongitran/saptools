import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import { CfLogsRuntime } from "../../src/runtime.js";
import type {
  CfLogsRuntimeEvent,
  CfLogsRuntimeOptions,
  CfSessionInput,
  RuntimeDependencies,
  RuntimeStreamState,
} from "../../src/types.js";

class FakeReadable extends EventEmitter {
  emitData(chunk: string): void {
    this.emit("data", chunk);
  }
}

class FakeProcess extends EventEmitter {
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
}

describe("CfLogsRuntime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fetchSnapshot populates state and emits a snapshot event", async () => {
    const prepareSession = vi.fn().mockResolvedValue(undefined);
    const fetchRecentLogsFromTarget = vi.fn().mockResolvedValue(
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT sample ready",
    );
    const persistSnapshot = vi.fn().mockResolvedValue({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT sample ready",
      fetchedAt: "2026-04-18T00:00:00.000Z",
      updatedAt: "2026-04-18T00:00:00.000Z",
      rowCount: 1,
      truncated: false,
    });
    const runtime = new CfLogsRuntime(
      {
        persistSnapshots: true,
        now: () => new Date("2026-04-18T00:00:00.000Z"),
      },
      {
        prepareSession,
        fetchRecentLogsFromTarget,
        persistSnapshot,
      },
    );
    const events: string[] = [];
    runtime.subscribe((event) => {
      events.push(event.type);
    });
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const snapshot = await runtime.fetchSnapshot("demo-app");

    expect(snapshot.rows).toHaveLength(1);
    expect(runtime.getState("demo-app")?.rows).toHaveLength(1);
    expect(events).toContain("snapshot");
    expect(persistSnapshot).toHaveBeenCalledTimes(1);
  });

  it("setActiveApps starts a stream, appends lines, and ignores unknown apps", async () => {
    const process = new FakeProcess();
    const stop = vi.fn();
    const spawnLogStreamFromTarget = vi.fn().mockReturnValue({ process, stop });
    const runtime = new CfLogsRuntime(
      {
        flushIntervalMs: 25,
        now: () => new Date("2026-04-18T00:00:00.000Z"),
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.setActiveApps(["demo-app", "missing-app"]);
    process.stdout.emitData(
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT sample ready\n",
    );
    await vi.advanceTimersByTimeAsync(30);

    expect(spawnLogStreamFromTarget).toHaveBeenCalledTimes(1);
    expect(runtime.getState("demo-app")?.rows).toHaveLength(1);
    expect(runtime.getState("demo-app")?.streamState?.status).toBe("streaming");
  });

  it("restarts an active stream after an unexpected exit", async () => {
    const firstProcess = new FakeProcess();
    const secondProcess = new FakeProcess();
    const spawnLogStreamFromTarget = vi
      .fn()
      .mockReturnValueOnce({ process: firstProcess, stop: vi.fn() })
      .mockReturnValueOnce({ process: secondProcess, stop: vi.fn() });
    const runtime = new CfLogsRuntime(
      {
        retryInitialMs: 100,
        retryMaxMs: 200,
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.setActiveApps(["demo-app"]);
    firstProcess.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(100);

    expect(spawnLogStreamFromTarget).toHaveBeenCalledTimes(2);
    expect(runtime.getState("demo-app")?.streamState?.status).toBe("streaming");
  });

  it("stopping an active app stops its stream and marks the state stopped", async () => {
    const process = new FakeProcess();
    const stop = vi.fn();
    const runtime = new CfLogsRuntime(
      {},
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget: vi.fn().mockReturnValue({ process, stop }),
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.setActiveApps(["demo-app"]);
    await runtime.setActiveApps([]);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(runtime.getState("demo-app")?.streamState?.status).toBe("stopped");
  });

  it("keeps full-fidelity text before persisting snapshots", async () => {
    const persistSnapshot = vi.fn().mockResolvedValue({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "credential-placeholder operator@example.test",
      fetchedAt: "2026-04-18T00:00:00.000Z",
      updatedAt: "2026-04-18T00:00:00.000Z",
      rowCount: 1,
      truncated: false,
    });
    const runtime = new CfLogsRuntime(
      {
        persistSnapshots: true,
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue(
          "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT credential-placeholder operator@example.test",
        ),
        persistSnapshot,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.fetchSnapshot("demo-app");

    expect(persistSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        rawText: expect.stringContaining("credential-placeholder operator@example.test"),
      }),
    );
  });

  it("filters snapshots by a relative time window before persisting", async () => {
    const persistSnapshot = vi.fn().mockResolvedValue({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "2026-04-12T10:00:00.00+0700 [APP/PROC/WEB/0] OUT inside window",
      fetchedAt: "2026-04-12T03:00:00.000Z",
      updatedAt: "2026-04-12T03:00:00.000Z",
      rowCount: 1,
      truncated: false,
    });
    const runtime = new CfLogsRuntime(
      {
        persistSnapshots: true,
        sinceMs: 60 * 60_000,
        now: () => new Date("2026-04-12T03:00:00.000Z"),
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue(
          [
            "2026-04-12T08:30:00.00+0700 [APP/PROC/WEB/0] OUT before window",
            "2026-04-12T10:00:00.00+0700 [APP/PROC/WEB/0] OUT inside window",
          ].join("\n"),
        ),
        persistSnapshot,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const snapshot = await runtime.fetchSnapshot("demo-app");

    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]?.id).toBe(1);
    expect(snapshot.rows[0]?.message).toBe("inside window");
    expect(snapshot.rawText).not.toContain("before window");
    expect(persistSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        rawText: expect.stringContaining("inside window"),
        rows: expect.arrayContaining([
          expect.objectContaining({ id: 1, message: "inside window" }),
        ]),
      }),
    );
  });

  it("filters snapshots by row search before updating state and persistence", async () => {
    const persistSnapshot = vi.fn().mockResolvedValue({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT Alpha Ready",
      fetchedAt: "2026-04-18T00:00:00.000Z",
      updatedAt: "2026-04-18T00:00:00.000Z",
      rowCount: 1,
      truncated: false,
    });
    const runtime = new CfLogsRuntime(
      {
        persistSnapshots: true,
        rowFilter: { searchTerm: "ALPHA" },
        now: () => new Date("2026-04-18T00:00:00.000Z"),
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue(
          [
            "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT Alpha Ready",
            "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT Beta Ready",
          ].join("\n"),
        ),
        persistSnapshot,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const snapshot = await runtime.fetchSnapshot("demo-app");

    expect(snapshot.rows.map((row) => row.message)).toEqual(["Alpha Ready"]);
    expect(snapshot.rawText).toContain("Alpha Ready");
    expect(snapshot.rawText).not.toContain("Beta Ready");
    expect(runtime.getState("demo-app")?.rawText).not.toContain("Beta Ready");
    expect(persistSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        rawText: expect.stringContaining("Alpha Ready"),
        rows: [expect.objectContaining({ id: 1, message: "Alpha Ready" })],
      }),
    );
  });

  it("throws when fetching a snapshot without a session or with an unknown app", async () => {
    const runtime = new CfLogsRuntime();
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await expect(runtime.fetchSnapshot("demo-app")).rejects.toThrow("No CF session configured.");

    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });

    await expect(runtime.fetchSnapshot("missing-app")).rejects.toThrow("Unknown app: missing-app");
  });

  it("retries when stream startup fails before eventually connecting", async () => {
    const process = new FakeProcess();
    const runtime = new CfLogsRuntime(
      {
        retryInitialMs: 100,
        retryMaxMs: 200,
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget: vi
          .fn()
          .mockImplementationOnce(() => {
            throw new Error("sample start failure");
          })
          .mockReturnValueOnce({ process, stop: vi.fn() }),
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.setActiveApps(["demo-app"]);
    expect(runtime.getState("demo-app")?.streamState?.status).toBe("error");

    await vi.advanceTimersByTimeAsync(100);
    expect(runtime.getState("demo-app")?.streamState?.status).toBe("streaming");
  });

  it("persists stream appends when configured", async () => {
    const process = new FakeProcess();
    const persistSnapshot = vi.fn().mockResolvedValue({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "sample",
      fetchedAt: "2026-04-18T00:00:00.000Z",
      updatedAt: "2026-04-18T00:00:00.000Z",
      rowCount: 1,
      truncated: false,
    });
    const runtime = new CfLogsRuntime(
      {
        flushIntervalMs: 25,
        persistStreamAppends: true,
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget: vi.fn().mockReturnValue({ process, stop: vi.fn() }),
        persistSnapshot,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.setActiveApps(["demo-app"]);
    process.stdout.emitData(
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT sample append\n",
    );
    await vi.advanceTimersByTimeAsync(30);

    expect(persistSnapshot).toHaveBeenCalled();
  });

  it("filters stream appends by minimum level before emitting and persisting", async () => {
    const process = new FakeProcess();
    const persistSnapshot = vi.fn().mockResolvedValue({
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT failed operation",
      fetchedAt: "2026-04-18T00:00:00.000Z",
      updatedAt: "2026-04-18T00:00:00.000Z",
      rowCount: 1,
      truncated: false,
    });
    const runtime = new CfLogsRuntime(
      {
        flushIntervalMs: 25,
        persistStreamAppends: true,
        rowFilter: { minLevel: "warn" },
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget: vi.fn().mockReturnValue({ process, stop: vi.fn() }),
        persistSnapshot,
      },
    );
    const appendedLines: string[] = [];
    runtime.subscribe((event) => {
      if (event.type === "append") {
        appendedLines.push(...event.lines);
      }
    });
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.setActiveApps(["demo-app"]);
    process.stdout.emitData(
      `${[
        "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT routine noted",
        "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT failed operation",
      ].join("\n")}\n`,
    );
    await vi.advanceTimersByTimeAsync(30);

    expect(runtime.getState("demo-app")?.rows.map((row) => row.message)).toEqual(["failed operation"]);
    expect(appendedLines.join("\n")).toContain("failed operation");
    expect(appendedLines.join("\n")).not.toContain("routine noted");
    expect(persistSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        rawText: expect.stringContaining("failed operation"),
        rows: [expect.objectContaining({ message: "failed operation" })],
      }),
    );
  });

  it("fetchSnapshot keeps credential-like log text unchanged", async () => {
    const runtime = new CfLogsRuntime(
      {},
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue(
          "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT credential-placeholder operator@example.test",
        ),
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const snapshot = await runtime.fetchSnapshot("demo-app");

    expect(snapshot.rawText).toContain("credential-placeholder");
    expect(snapshot.rawText).toContain("operator@example.test");
  });

  it("re-prepares the session and retries when the CF target has drifted (stale-target recovery)", async () => {
    const prepareSession = vi.fn().mockResolvedValue(undefined);
    const fetchRecentLogsFromTarget = vi
      .fn()
      .mockRejectedValueOnce(new Error('Failed to fetch recent logs for app "demo-app". (cli: not logged in)'))
      .mockResolvedValueOnce(
        "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT recovered",
      );
    const runtime = new CfLogsRuntime(
      {},
      {
        prepareSession,
        fetchRecentLogsFromTarget,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const snapshot = await runtime.fetchSnapshot("demo-app");

    expect(snapshot.rows).toHaveLength(1);
    expect(prepareSession).toHaveBeenCalledTimes(2);
    expect(fetchRecentLogsFromTarget).toHaveBeenCalledTimes(2);
  });

  it("propagates non-stale errors without re-preparing", async () => {
    const prepareSession = vi.fn().mockResolvedValue(undefined);
    const fetchRecentLogsFromTarget = vi
      .fn()
      .mockRejectedValue(new Error('Failed to fetch recent logs for app "demo-app". (cli: app not found)'));
    const runtime = new CfLogsRuntime(
      {},
      {
        prepareSession,
        fetchRecentLogsFromTarget,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await expect(runtime.fetchSnapshot("demo-app")).rejects.toThrow(/app not found/);
    expect(prepareSession).toHaveBeenCalledTimes(1);
    expect(fetchRecentLogsFromTarget).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent prepareSession calls", async () => {
    let resolvePrepare: (() => void) | undefined;
    const prepareSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePrepare = resolve;
        }),
    );
    const firstProcess = new FakeProcess();
    const secondProcess = new FakeProcess();
    const spawnLogStreamFromTarget = vi
      .fn()
      .mockReturnValueOnce({ process: firstProcess, stop: vi.fn() })
      .mockReturnValueOnce({ process: secondProcess, stop: vi.fn() });
    const runtime = new CfLogsRuntime(
      {},
      {
        prepareSession,
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([
      { name: "demo-app-a", runningInstances: 1 },
      { name: "demo-app-b", runningInstances: 1 },
    ]);

    const activePromise = runtime.setActiveApps(["demo-app-a", "demo-app-b"]);
    await vi.advanceTimersByTimeAsync(0);
    resolvePrepare?.();
    await activePromise;

    expect(prepareSession).toHaveBeenCalledTimes(1);
    expect(spawnLogStreamFromTarget).toHaveBeenCalledTimes(2);
  });

  it("clears pending reconnect and flush timers when the app is deactivated", async () => {
    const process = new FakeProcess();
    const stop = vi.fn();
    const spawnLogStreamFromTarget = vi.fn().mockReturnValue({ process, stop });
    const runtime = new CfLogsRuntime(
      {
        flushIntervalMs: 50,
        retryInitialMs: 100,
      },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn(),
        spawnLogStreamFromTarget,
      },
    );
    runtime.setSession({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
    });
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await runtime.setActiveApps(["demo-app"]);
    process.stdout.emitData(
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT sample append\n",
    );
    process.emit("exit", 1, null);
    await runtime.setActiveApps([]);
    await vi.advanceTimersByTimeAsync(150);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(spawnLogStreamFromTarget).toHaveBeenCalledTimes(1);
  });
});

const SESSION: CfSessionInput = {
  region: "ap10",
  email: "operator@example.test",
  password: "credential-placeholder",
  org: "sample-org",
  space: "sample",
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
};

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function createDeferred(): Deferred {
  let resolvePromise: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: () => {
      resolvePromise();
    },
  };
}

function createStreamRuntime(
  children: readonly FakeProcess[],
  options: CfLogsRuntimeOptions = {},
  dependencies: RuntimeDependencies = {},
): { readonly runtime: CfLogsRuntime; readonly spawn: Mock; readonly stops: readonly Mock[] } {
  const spawn = vi.fn();
  const stops: Mock[] = [];
  for (const child of children) {
    const stop = vi.fn();
    stops.push(stop);
    spawn.mockReturnValueOnce({ process: child, stop });
  }
  const runtime = new CfLogsRuntime(
    { flushIntervalMs: 25, retryInitialMs: 100, retryMaxMs: 200, ...options },
    {
      prepareSession: vi.fn().mockResolvedValue(undefined),
      spawnLogStreamFromTarget: spawn,
      ...dependencies,
    },
  );
  runtime.setSession(SESSION);
  runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);
  return { runtime, spawn, stops };
}

function streamStateOf(runtime: CfLogsRuntime, appName = "demo-app"): RuntimeStreamState | undefined {
  return runtime.getState(appName)?.streamState;
}

function recordAppends(runtime: CfLogsRuntime): (readonly string[])[] {
  const appended: (readonly string[])[] = [];
  runtime.subscribe((event) => {
    if (event.type === "append") {
      appended.push(event.lines);
    }
  });
  return appended;
}

describe("CfLogsRuntime catalog, preparation and stream lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("trims catalog names, skips blank and duplicate apps, and lists states alphabetically", () => {
    const runtime = new CfLogsRuntime();

    runtime.setAvailableApps([
      { name: "zeta-app", runningInstances: 1 },
      { name: "   ", runningInstances: 4 },
      { name: " alpha-app ", runningInstances: 2 },
      { name: "alpha-app", runningInstances: 9 },
    ]);

    expect(runtime.listStates().map((state) => [state.appName, state.runningInstances])).toEqual([
      ["alpha-app", 2],
      ["zeta-app", 1],
    ]);
  });

  it("forgets apps dropped from the catalog and stops their streams", async () => {
    const { runtime, stops } = createStreamRuntime([new FakeProcess()]);
    runtime.setAvailableApps([
      { name: "demo-app", runningInstances: 1 },
      { name: "idle-app", runningInstances: 1 },
    ]);
    await runtime.setActiveApps(["demo-app"]);

    runtime.setAvailableApps([]);

    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(runtime.getState("demo-app")).toBeUndefined();
    expect(runtime.getState("idle-app")).toBeUndefined();
    expect(runtime.listStates()).toEqual([]);
  });

  it("keeps a running stream when the same app stays active", async () => {
    const { runtime, spawn, stops } = createStreamRuntime([new FakeProcess()]);

    await runtime.setActiveApps(["demo-app"]);
    await runtime.setActiveApps([" demo-app "]);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(stops[0]).not.toHaveBeenCalled();
    expect(streamStateOf(runtime)?.status).toBe("streaming");
  });

  it("stops notifying a listener after it unsubscribes", async () => {
    const runtime = new CfLogsRuntime(
      {},
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue("2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT ready"),
      },
    );
    runtime.setSession(SESSION);
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);
    const removed = vi.fn();
    const kept = vi.fn();
    const unsubscribe = runtime.subscribe(removed);
    runtime.subscribe(kept);

    unsubscribe();
    await runtime.fetchSnapshot("demo-app");

    expect(removed).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledWith(expect.objectContaining({ type: "snapshot", appName: "demo-app" }));
  });

  it("shares one in-flight session preparation between concurrent snapshot fetches", async () => {
    const preparation = createDeferred();
    const prepareSession = vi.fn(() => preparation.promise);
    const runtime = new CfLogsRuntime(
      {},
      {
        prepareSession,
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue("2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT ready"),
      },
    );
    runtime.setSession(SESSION);
    runtime.setAvailableApps([
      { name: "demo-app-a", runningInstances: 1 },
      { name: "demo-app-b", runningInstances: 1 },
    ]);

    const first = runtime.fetchSnapshot("demo-app-a");
    const second = runtime.fetchSnapshot("demo-app-b");
    preparation.resolve();
    const snapshots = await Promise.all([first, second]);

    expect(prepareSession).toHaveBeenCalledTimes(1);
    expect(snapshots.map((snapshot) => [snapshot.appName, snapshot.rows.length])).toEqual([
      ["demo-app-a", 1],
      ["demo-app-b", 1],
    ]);
  });

  it("rejects a snapshot whose session was replaced mid-preparation, then prepares the new session", async () => {
    const preparation = createDeferred();
    const prepareSession = vi
      .fn()
      .mockImplementationOnce(() => preparation.promise)
      .mockResolvedValue(undefined);
    const fetchRecentLogsFromTarget = vi.fn().mockResolvedValue("");
    const runtime = new CfLogsRuntime({}, { prepareSession, fetchRecentLogsFromTarget });
    runtime.setSession(SESSION);
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const stale = runtime.fetchSnapshot("demo-app");
    runtime.setSession({ ...SESSION, space: "other-space" });
    preparation.resolve();

    await expect(stale).rejects.toThrow("CF session changed while preparing logs.");
    expect(fetchRecentLogsFromTarget).not.toHaveBeenCalled();
    await expect(runtime.fetchSnapshot("demo-app")).resolves.toMatchObject({ appName: "demo-app", rows: [] });
    expect(prepareSession).toHaveBeenCalledTimes(2);
    expect(prepareSession).toHaveBeenLastCalledWith(expect.objectContaining({ space: "other-space" }));
  });

  it("passes the session CF home and command to the snapshot and stream calls", async () => {
    const fetchRecentLogsFromTarget = vi.fn().mockResolvedValue("");
    const { runtime, spawn } = createStreamRuntime([new FakeProcess()], {}, { fetchRecentLogsFromTarget });
    runtime.setSession({ ...SESSION, cfHomeDir: "/tmp/demo-cf-home", command: "sample-cf" });

    await runtime.fetchSnapshot("demo-app");
    await runtime.setActiveApps(["demo-app"]);

    const expected = { appName: "demo-app", cfHomeDir: "/tmp/demo-cf-home", command: "sample-cf" };
    expect(fetchRecentLogsFromTarget).toHaveBeenCalledWith(expected);
    expect(spawn).toHaveBeenCalledWith(expected);
  });

  it("does not spawn a stream for an app deactivated while the session was preparing", async () => {
    const preparation = createDeferred();
    const { runtime, spawn } = createStreamRuntime(
      [new FakeProcess()],
      {},
      { prepareSession: vi.fn(() => preparation.promise) },
    );

    const activation = runtime.setActiveApps(["demo-app"]);
    await runtime.setActiveApps([]);
    preparation.resolve();
    await activation;

    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports a generic start failure when preparation rejects with a non-Error value", async () => {
    const { runtime, spawn } = createStreamRuntime([], {}, { prepareSession: vi.fn().mockRejectedValue("offline") });

    await runtime.setActiveApps(["demo-app"]);

    expect(streamStateOf(runtime)).toMatchObject({ status: "error", message: "Failed to start log stream." });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("propagates a snapshot failure that is not an Error without re-preparing", async () => {
    const prepareSession = vi.fn().mockResolvedValue(undefined);
    const fetchRecentLogsFromTarget = vi.fn().mockRejectedValue("connection dropped");
    const runtime = new CfLogsRuntime({}, { prepareSession, fetchRecentLogsFromTarget });
    runtime.setSession(SESSION);
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    await expect(runtime.fetchSnapshot("demo-app")).rejects.toBe("connection dropped");
    expect(prepareSession).toHaveBeenCalledTimes(1);
    expect(fetchRecentLogsFromTarget).toHaveBeenCalledTimes(1);
  });

  it("ignores a row filter that selects every row and keeps the raw snapshot text", async () => {
    const rawLogs = [
      "Retrieving logs for app demo-app in org sample-org / space sample as operator@example.test...",
      "",
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT one",
      "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] ERR two failed",
    ].join("\n");
    const runtime = new CfLogsRuntime(
      { rowFilter: { level: "all", searchTerm: "   " } },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue(rawLogs),
      },
    );
    runtime.setSession(SESSION);
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const snapshot = await runtime.fetchSnapshot("demo-app");

    expect(snapshot.rawText).toBe(rawLogs);
    expect(snapshot.rows.map((row) => row.message)).toEqual(["one", "two failed"]);
  });

  it("keeps only rows of an exact level filter and rebuilds the raw text from them", async () => {
    const runtime = new CfLogsRuntime(
      { rowFilter: { level: "error" } },
      {
        prepareSession: vi.fn().mockResolvedValue(undefined),
        fetchRecentLogsFromTarget: vi.fn().mockResolvedValue(
          [
            "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT one",
            "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] ERR two failed",
            '2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] OUT {"level":"fatal","msg":"three"}',
          ].join("\n"),
        ),
      },
    );
    runtime.setSession(SESSION);
    runtime.setAvailableApps([{ name: "demo-app", runningInstances: 1 }]);

    const snapshot = await runtime.fetchSnapshot("demo-app");

    expect(snapshot.rows.map((row) => [row.id, row.message])).toEqual([[1, "two failed"]]);
    expect(snapshot.rawText).toBe("2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] ERR two failed");
  });

  it("joins chunks split mid-line and batches stdout and stderr lines into one flush", async () => {
    const child = new FakeProcess();
    const { runtime } = createStreamRuntime([child]);
    const appended = recordAppends(runtime);
    await runtime.setActiveApps(["demo-app"]);

    child.stdout.emitData("2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT first ");
    child.stdout.emitData("half\n2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT second\n");
    child.stderr.emitData("2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] ERR third\n");
    await vi.advanceTimersByTimeAsync(30);

    expect(appended).toEqual([
      [
        "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT first half",
        "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT second",
        "2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] ERR third",
      ],
    ]);
    expect(runtime.getState("demo-app")?.rows.map((row) => row.message)).toEqual(["first half", "second", "third"]);
  });

  it("emits filtered stream appends only for newly matching rows", async () => {
    const child = new FakeProcess();
    const persistSnapshot = vi.fn().mockResolvedValue(undefined);
    const { runtime } = createStreamRuntime(
      [child],
      { rowFilter: { minLevel: "error" }, persistStreamAppends: true },
      { persistSnapshot },
    );
    const appended = recordAppends(runtime);
    await runtime.setActiveApps(["demo-app"]);

    child.stdout.emitData("2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT routine noted\n");
    await vi.advanceTimersByTimeAsync(30);
    expect(appended).toEqual([]);
    expect(persistSnapshot).not.toHaveBeenCalled();

    child.stdout.emitData("2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] ERR first failure\n");
    await vi.advanceTimersByTimeAsync(30);
    child.stdout.emitData("2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] ERR second failure\n");
    await vi.advanceTimersByTimeAsync(30);

    expect(appended).toEqual([
      ["2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] ERR first failure"],
      ["2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] ERR second failure"],
    ]);
    expect(runtime.getState("demo-app")?.rows.map((row) => row.message)).toEqual(["first failure", "second failure"]);
    expect(persistSnapshot).toHaveBeenCalledTimes(2);
  });

  it("flushes a trailing partial line when the stream exits, then reconnects", async () => {
    const first = new FakeProcess();
    const { runtime, spawn } = createStreamRuntime([first, new FakeProcess()]);
    await runtime.setActiveApps(["demo-app"]);

    first.stdout.emitData("2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT last words");
    first.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);

    expect(runtime.getState("demo-app")?.rows.map((row) => row.message)).toEqual(["last words"]);
    expect(streamStateOf(runtime)).toMatchObject({ status: "reconnecting", message: "Stream exited (0)." });
    await vi.advanceTimersByTimeAsync(100);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(streamStateOf(runtime)?.status).toBe("streaming");
  });

  it("names the signal of a stream killed without an exit code", async () => {
    const first = new FakeProcess();
    const { runtime } = createStreamRuntime([first, new FakeProcess()]);
    await runtime.setActiveApps(["demo-app"]);

    first.emit("exit", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);

    expect(streamStateOf(runtime)).toMatchObject({ status: "reconnecting", message: expect.stringContaining("SIGTERM") });
  });

  it("reports stream process errors and reconnects after the retry delay", async () => {
    const first = new FakeProcess();
    const { runtime, spawn } = createStreamRuntime([first, new FakeProcess()]);
    await runtime.setActiveApps(["demo-app"]);

    first.emit("error", new Error("spawn cf ENOENT"));
    await vi.advanceTimersByTimeAsync(0);

    expect(streamStateOf(runtime)).toMatchObject({ status: "error", message: "spawn cf ENOENT" });
    expect(spawn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(streamStateOf(runtime)?.status).toBe("streaming");
  });

  it("keeps a single pending reconnect when a stream emits both error and exit", async () => {
    const first = new FakeProcess();
    const { runtime, spawn } = createStreamRuntime([first, new FakeProcess()]);
    await runtime.setActiveApps(["demo-app"]);

    first.emit("error", new Error("spawn cf ENOENT"));
    first.emit("exit", null, null);
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("ignores exit and error events from a stream that was already replaced", async () => {
    const first = new FakeProcess();
    const { runtime, spawn } = createStreamRuntime([first, new FakeProcess()]);
    await runtime.setActiveApps(["demo-app"]);
    await runtime.setActiveApps([]);
    await runtime.setActiveApps(["demo-app"]);
    const events: CfLogsRuntimeEvent[] = [];
    runtime.subscribe((event) => {
      events.push(event);
    });

    first.emit("exit", 1, null);
    first.emit("error", new Error("late failure"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(events).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(streamStateOf(runtime)?.status).toBe("streaming");
  });

  it("ends stopped without reconnecting when a stream error races a deactivation", async () => {
    const first = new FakeProcess();
    const { runtime, spawn, stops } = createStreamRuntime([first]);
    await runtime.setActiveApps(["demo-app"]);

    first.emit("error", new Error("pipe closed"));
    await runtime.setActiveApps([]);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(streamStateOf(runtime)?.status).toBe("stopped");
    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops buffered lines when the app is deactivated before the flush", async () => {
    const child = new FakeProcess();
    const { runtime } = createStreamRuntime([child]);
    const appended = recordAppends(runtime);
    await runtime.setActiveApps(["demo-app"]);

    child.stdout.emitData("2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT never flushed\n");
    expect(vi.getTimerCount()).toBe(1);
    await runtime.setActiveApps([]);
    await vi.advanceTimersByTimeAsync(100);

    expect(vi.getTimerCount()).toBe(0);
    expect(appended).toEqual([]);
    expect(runtime.getState("demo-app")?.rows).toEqual([]);
  });

  it("restarts a reconnecting app at once when re-activated and cancels the pending reconnect on stop", async () => {
    const first = new FakeProcess();
    const { runtime, spawn, stops } = createStreamRuntime([first, new FakeProcess()]);
    await runtime.setActiveApps(["demo-app"]);
    first.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(streamStateOf(runtime)?.status).toBe("reconnecting");

    await runtime.setActiveApps(["demo-app"]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(streamStateOf(runtime)?.status).toBe("streaming");

    await runtime.setActiveApps([]);
    expect(stops[1]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("cancels a pending reconnect and reports the app stopped when the session changes", async () => {
    const first = new FakeProcess();
    const { runtime, spawn } = createStreamRuntime([first, new FakeProcess()]);
    await runtime.setActiveApps(["demo-app"]);
    first.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(0);

    runtime.setSession({ ...SESSION, space: "other-space" });

    expect(streamStateOf(runtime)?.status).toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("dispose stops streams and pending reconnects without emitting events", async () => {
    const live = new FakeProcess();
    const failing = new FakeProcess();
    const { runtime, spawn, stops } = createStreamRuntime([live, failing]);
    runtime.setAvailableApps([
      { name: "demo-app", runningInstances: 1 },
      { name: "worker-app", runningInstances: 1 },
    ]);
    await runtime.setActiveApps(["demo-app", "worker-app"]);
    failing.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    const events: CfLogsRuntimeEvent[] = [];
    runtime.subscribe((event) => {
      events.push(event);
    });

    await runtime.dispose();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(events).toEqual([]);
    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
