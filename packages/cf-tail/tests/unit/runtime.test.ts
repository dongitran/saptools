import { EventEmitter } from "node:events";

import type {
  AppCatalogEntry,
  LogStoreEntry,
  LogStreamHandle,
  LogStreamProcess,
  PersistSnapshotInput,
} from "@saptools/cf-logs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CfTailRuntime } from "../../src/runtime.js";
import type {
  CfTailEvent,
  CfTailRuntimeDependencies,
  CfTailRuntimeOptions,
} from "../../src/types.js";

interface FakeStream {
  readonly emitter: EventEmitter;
  readonly stdout: EventEmitter;
  readonly stderr: EventEmitter;
  killed: boolean;
}

interface FakeStreamHandle extends LogStreamHandle {
  readonly fake: FakeStream;
}

function createFakeStreamHandle(): FakeStreamHandle {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const emitter = new EventEmitter();
  const fake: FakeStream = { emitter, stdout, stderr, killed: false };
  const process = {
    stdout,
    stderr,
    on(event: string, listener: (...args: never[]) => void): LogStreamProcess {
      emitter.on(event, listener as (...args: unknown[]) => void);
      return process;
    },
  } as unknown as LogStreamProcess;
  return {
    fake,
    process,
    stop(): void {
      fake.killed = true;
      emitter.emit("exit", 0, null);
    },
  };
}

const session = {
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
  email: "user@example.com",
  password: "secret",
  org: "sample-org",
  space: "sample",
} as const;

function buildRuntimeWith(
  apps: readonly AppCatalogEntry[],
  options: {
    readonly streamHandles?: Map<string, FakeStreamHandle>;
    readonly rediscoverIntervalMs?: number;
  } = {},
): { readonly runtime: CfTailRuntime; readonly events: CfTailEvent[] } {
  const events: CfTailEvent[] = [];
  const streamHandles = options.streamHandles ?? new Map<string, FakeStreamHandle>();
  const dependencies: CfTailRuntimeDependencies = {
    discoverApps: vi.fn(async () => apps),
    prepareSession: async () => undefined,
    fetchRecentLogsFromTarget: async () => "",
    spawnLogStreamFromTarget: ({ appName }) => {
      const handle = createFakeStreamHandle();
      streamHandles.set(appName, handle);
      return handle;
    },
  };
  const runtime = new CfTailRuntime(
    {
      flushIntervalMs: 5,
      ...(options.rediscoverIntervalMs === undefined
        ? { rediscoverIntervalMs: 0 }
        : { rediscoverIntervalMs: options.rediscoverIntervalMs }),
    },
    dependencies,
  );
  runtime.subscribe((event) => {
    events.push(event);
  });
  runtime.setSession({ ...session });
  return { runtime, events };
}

async function flushTimers(ms = 20): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe("CfTailRuntime", () => {
  it("emits a discovery event with the matching apps and initial=true", async () => {
    const { runtime, events } = buildRuntimeWith([
      { name: "alpha", runningInstances: 1 },
      { name: "beta", runningInstances: 1 },
    ]);
    await runtime.start();
    await runtime.stop();
    const discovery = events.find((event) => event.type === "discovery");
    expect(discovery).toBeDefined();
    if (discovery?.type === "discovery") {
      expect(discovery.apps.map((app) => app.name)).toEqual(["alpha", "beta"]);
      expect(discovery.addedApps).toEqual(["alpha", "beta"]);
      expect(discovery.initial).toBe(true);
      expect(discovery.changed).toBe(true);
    }
  });

  it("marks subsequent rediscoveries as initial=false changed=false when the catalog is unchanged", async () => {
    const apps = [{ name: "alpha", runningInstances: 1 }];
    const events: CfTailEvent[] = [];
    const dependencies: CfTailRuntimeDependencies = {
      discoverApps: vi.fn(async () => apps),
      prepareSession: async () => undefined,
      fetchRecentLogsFromTarget: async () => "",
      spawnLogStreamFromTarget: () => createFakeStreamHandle(),
    };
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 5, flushIntervalMs: 5 },
      dependencies,
    );
    runtime.subscribe((event) => {
      events.push(event);
    });
    runtime.setSession({ ...session });
    await runtime.start();
    await flushTimers(40);
    await runtime.stop();
    const discoveries = events.filter(
      (event): event is Extract<typeof event, { readonly type: "discovery" }> =>
        event.type === "discovery",
    );
    expect(discoveries.length).toBeGreaterThanOrEqual(2);
    expect(discoveries[0]?.initial).toBe(true);
    const subsequent = discoveries.slice(1);
    expect(subsequent.every((event) => !event.initial)).toBe(true);
    expect(subsequent.every((event) => !event.changed)).toBe(true);
  });

  it("forwards stream lines from CfLogsRuntime as lines events with tagged rows", async () => {
    const handles = new Map<string, FakeStreamHandle>();
    const { runtime, events } = buildRuntimeWith(
      [{ name: "alpha", runningInstances: 1 }],
      { streamHandles: handles },
    );
    await runtime.start();
    const handle = handles.get("alpha");
    expect(handle).toBeDefined();
    handle?.fake.stdout.emit(
      "data",
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT hello\n",
    );
    await flushTimers();
    await runtime.stop();
    const lineEvents = events.filter((event) => event.type === "lines");
    expect(lineEvents.length).toBeGreaterThan(0);
    if (lineEvents[0]?.type === "lines") {
      expect(lineEvents[0].appName).toBe("alpha");
      expect(lineEvents[0].lines.length).toBeGreaterThan(0);
      expect(lineEvents[0].rows.length).toBeGreaterThan(0);
      expect(lineEvents[0].rows[0]?.appName).toBe("alpha");
    }
  });

  it("does not double-emit rows when continuations are appended (regression)", async () => {
    const handles = new Map<string, FakeStreamHandle>();
    const { runtime, events } = buildRuntimeWith(
      [{ name: "alpha", runningInstances: 1 }],
      { streamHandles: handles },
    );
    await runtime.start();
    const handle = handles.get("alpha");
    expect(handle).toBeDefined();
    // First emit: a single CF row.
    handle?.fake.stdout.emit(
      "data",
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT first row\n",
    );
    await flushTimers(20);
    // Second emit: a continuation line that the parser merges into the previous row,
    // PLUS a brand-new row. cf-logs reports lines.length=2 but only 1 new row exists.
    handle?.fake.stdout.emit(
      "data",
      "continuation line\n2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT second row\n",
    );
    await flushTimers(20);
    await runtime.stop();
    const lineEvents = events.filter(
      (event): event is Extract<typeof event, { readonly type: "lines" }> =>
        event.type === "lines",
    );
    const allEmittedIds = lineEvents.flatMap((event) => event.rows.map((row) => row.id));
    const uniqueIds = new Set(allEmittedIds);
    expect(uniqueIds.size).toBe(allEmittedIds.length);
  });

  it("emits a discovery-error when discovery fails", async () => {
    const events: CfTailEvent[] = [];
    const dependencies: CfTailRuntimeDependencies = {
      discoverApps: vi.fn(async () => {
        throw new Error("network down");
      }),
      prepareSession: async () => undefined,
      fetchRecentLogsFromTarget: async () => "",
      spawnLogStreamFromTarget: () => createFakeStreamHandle(),
    };
    const runtime = new CfTailRuntime({ rediscoverIntervalMs: 0 }, dependencies);
    runtime.subscribe((event) => {
      events.push(event);
    });
    runtime.setSession({ ...session });
    await expect(runtime.start()).rejects.toThrow("network down");
    expect(events.find((event) => event.type === "discovery-error")).toBeDefined();
  });

  it("requires a session before starting", async () => {
    const runtime = new CfTailRuntime({ rediscoverIntervalMs: 0 }, {
      discoverApps: async () => [],
    });
    await expect(runtime.start()).rejects.toThrow("No CF session configured.");
  });

  it("clearing the session resets the available apps", async () => {
    const { runtime, events } = buildRuntimeWith([
      { name: "alpha", runningInstances: 1 },
    ]);
    await runtime.start();
    runtime.setSession(null);
    expect(runtime.listAppStates()).toEqual([]);
    await runtime.stop();
    expect(events.some((event) => event.type === "discovery")).toBe(true);
  });

  it("forwards stream-state events from CfLogsRuntime", async () => {
    const handles = new Map<string, FakeStreamHandle>();
    const { runtime, events } = buildRuntimeWith(
      [{ name: "alpha", runningInstances: 1 }],
      { streamHandles: handles },
    );
    await runtime.start();
    await flushTimers(10);
    await runtime.stop();
    expect(events.some((event) => event.type === "stream-state")).toBe(true);
  });

  it("ignores duplicate start and stop calls", async () => {
    const { runtime } = buildRuntimeWith([{ name: "alpha", runningInstances: 1 }]);
    await runtime.start();
    await runtime.start();
    await runtime.stop();
    await runtime.stop();
  });

  it("reschedules discovery on the configured interval", async () => {
    const apps = [{ name: "alpha", runningInstances: 1 }];
    const discoverApps = vi.fn(async () => apps);
    const dependencies: CfTailRuntimeDependencies = {
      discoverApps,
      prepareSession: async () => undefined,
      fetchRecentLogsFromTarget: async () => "",
      spawnLogStreamFromTarget: () => createFakeStreamHandle(),
    };
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 5, flushIntervalMs: 5 },
      dependencies,
    );
    runtime.setSession({ ...session });
    await runtime.start();
    await flushTimers(40);
    await runtime.stop();
    expect(discoverApps.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

type DiscoverApps = NonNullable<CfTailRuntimeDependencies["discoverApps"]>;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function discoverAlways(apps: readonly AppCatalogEntry[]): DiscoverApps {
  return async (): Promise<readonly AppCatalogEntry[]> => apps;
}

function streamingDependencies(
  discoverApps: DiscoverApps,
  handles: Map<string, FakeStreamHandle>,
): CfTailRuntimeDependencies {
  return {
    discoverApps,
    prepareSession: async (): Promise<void> => undefined,
    fetchRecentLogsFromTarget: async (): Promise<string> => "",
    spawnLogStreamFromTarget: ({ appName }) => {
      const handle = createFakeStreamHandle();
      handles.set(appName, handle);
      return handle;
    },
  };
}

function collectEvents(runtime: CfTailRuntime): CfTailEvent[] {
  const events: CfTailEvent[] = [];
  runtime.subscribe((event) => {
    events.push(event);
  });
  return events;
}

function eventsOfType<T extends CfTailEvent["type"]>(
  events: readonly CfTailEvent[],
  type: T,
): Extract<CfTailEvent, { readonly type: T }>[] {
  return events.filter(
    (event): event is Extract<CfTailEvent, { readonly type: T }> => event.type === type,
  );
}

function streamLine(second: number, message: string): string {
  return `2026-04-12T09:14:${second.toString()}.00+0700 [APP/PROC/WEB/0] OUT ${message}`;
}

describe("CfTailRuntime scheduling and options", () => {
  const alpha = { name: "alpha", runningInstances: 1 };
  const beta = { name: "beta", runningInstances: 1 };
  const gamma = { name: "gamma", runningInstances: 1 };
  const fixedNow = new Date("2026-04-12T02:14:43.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each<[string, CfTailRuntimeOptions]>([
    ["unset", {}],
    ["NaN", { rediscoverIntervalMs: Number.NaN }],
    ["infinite", { rediscoverIntervalMs: Number.POSITIVE_INFINITY }],
  ])("rediscovers every 30 seconds when the interval is %s", async (_label, options) => {
    const discoverApps = vi.fn(discoverAlways([alpha]));
    const runtime = new CfTailRuntime(options, streamingDependencies(discoverApps, new Map()));
    runtime.setSession({ ...session });

    await runtime.start();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(discoverApps).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(discoverApps).toHaveBeenCalledTimes(2);
    await runtime.stop();
  });

  it("never rediscovers when the interval is negative", async () => {
    const discoverApps = vi.fn(discoverAlways([alpha]));
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: -1_000 },
      streamingDependencies(discoverApps, new Map()),
    );
    runtime.setSession({ ...session });

    await runtime.start();
    await vi.advanceTimersByTimeAsync(120_000);
    await runtime.stop();

    expect(discoverApps).toHaveBeenCalledOnce();
  });

  it("does not start the rediscovery loop when stopped during the first discovery", async () => {
    const firstDiscovery = createDeferred<readonly AppCatalogEntry[]>();
    const discoverApps = vi.fn(
      async (): Promise<readonly AppCatalogEntry[]> => await firstDiscovery.promise,
    );
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 1_000 },
      streamingDependencies(discoverApps, new Map()),
    );
    runtime.setSession({ ...session });

    const started = runtime.start();
    await runtime.stop();
    firstDiscovery.resolve([]);
    await started;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(discoverApps).toHaveBeenCalledOnce();
  });

  it("stops rescheduling when stop() lands during a scheduled rediscovery", async () => {
    const rediscovery = createDeferred<readonly AppCatalogEntry[]>();
    const discoverApps = vi
      .fn<DiscoverApps>()
      .mockResolvedValueOnce([alpha])
      .mockReturnValueOnce(rediscovery.promise);
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 1_000 },
      streamingDependencies(discoverApps, new Map()),
    );
    runtime.setSession({ ...session });

    await runtime.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(discoverApps).toHaveBeenCalledTimes(2);
    await runtime.stop();
    rediscovery.reject(new Error("cf apps interrupted"));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(discoverApps).toHaveBeenCalledTimes(2);
  });

  // A quick stop()/start() while the first discovery is pending currently leaves two rediscovery loops running,
  // which is a known runtime bug. This test only checks that stop() ends every loop; it does not endorse the duplicate.
  it("stops every rediscovery loop on stop(), even after a quick stop/start", async () => {
    const firstDiscovery = createDeferred<readonly AppCatalogEntry[]>();
    const secondDiscovery = createDeferred<readonly AppCatalogEntry[]>();
    const discoverApps = vi
      .fn<DiscoverApps>()
      .mockResolvedValue([])
      .mockReturnValueOnce(firstDiscovery.promise)
      .mockReturnValueOnce(secondDiscovery.promise);
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 1_000 },
      streamingDependencies(discoverApps, new Map()),
    );
    runtime.setSession({ ...session });

    const firstStart = runtime.start();
    await runtime.stop();
    const secondStart = runtime.start();
    firstDiscovery.resolve([]);
    secondDiscovery.resolve([]);
    await Promise.all([firstStart, secondStart]);
    await runtime.stop();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(discoverApps).toHaveBeenCalledTimes(2);
  });

  it("reports a non-Error discovery failure by its string form", async () => {
    const failure: unknown = "cf apps exited with status 1";
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0, now: () => fixedNow },
      streamingDependencies(async (): Promise<readonly AppCatalogEntry[]> => {
        throw failure;
      }, new Map()),
    );
    const events = collectEvents(runtime);
    runtime.setSession({ ...session });

    await expect(runtime.start()).rejects.toBe(failure);
    expect(events).toEqual([
      { type: "discovery-error", message: "cf apps exited with status 1", at: fixedNow.toISOString() },
    ]);
  });

  it("applies the app filter to discovered apps and reports apps removed on rediscovery", async () => {
    const discoverApps = vi
      .fn<DiscoverApps>()
      .mockResolvedValueOnce([alpha, beta, gamma])
      .mockResolvedValueOnce([alpha, gamma]);
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0 },
      streamingDependencies(discoverApps, new Map()),
    );
    const events = collectEvents(runtime);
    runtime.setSession({ ...session });
    runtime.setAppFilter({ exclude: ["gamma"] });

    await runtime.start();
    await runtime.refreshDiscovery();
    await runtime.stop();

    expect(discoverApps).toHaveBeenNthCalledWith(1, { ...session, exclude: ["gamma"] });
    expect(
      eventsOfType(events, "discovery").map(({ apps, addedApps, removedApps, initial, changed }) => ({
        apps: apps.map((app) => app.name),
        addedApps,
        removedApps,
        initial,
        changed,
      })),
    ).toEqual([
      { apps: ["alpha", "beta"], addedApps: ["alpha", "beta"], removedApps: [], initial: true, changed: true },
      { apps: ["alpha"], addedApps: [], removedApps: ["beta"], initial: false, changed: true },
    ]);
  });

  it("emits rows again for an app that disappears and comes back with a new stream", async () => {
    const discoverApps = vi
      .fn<DiscoverApps>()
      .mockResolvedValueOnce([alpha])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([alpha]);
    const handles = new Map<string, FakeStreamHandle>();
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0, flushIntervalMs: 10 },
      streamingDependencies(discoverApps, handles),
    );
    const events = collectEvents(runtime);
    runtime.setSession({ ...session });

    await runtime.start();
    handles.get("alpha")?.fake.stdout.emit("data", `${streamLine(40, "before restart")}\n`);
    await vi.advanceTimersByTimeAsync(10);
    await runtime.refreshDiscovery();
    await runtime.refreshDiscovery();
    handles.get("alpha")?.fake.stdout.emit("data", `${streamLine(41, "after restart")}\n`);
    await vi.advanceTimersByTimeAsync(10);
    await runtime.stop();

    expect(
      eventsOfType(events, "lines").map((event) =>
        event.rows.map((row) => `${row.id.toString()}:${row.message}`),
      ),
    ).toEqual([["1:before restart"], ["1:after restart"]]);
  });

  it("emits a lines event without new rows when only a continuation line arrives", async () => {
    const handles = new Map<string, FakeStreamHandle>();
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0, flushIntervalMs: 10 },
      streamingDependencies(discoverAlways([alpha]), handles),
    );
    const events = collectEvents(runtime);
    runtime.setSession({ ...session });

    await runtime.start();
    const stdout = handles.get("alpha")?.fake.stdout;
    stdout?.emit("data", `${streamLine(40, "request failed")}\n`);
    await vi.advanceTimersByTimeAsync(10);
    stdout?.emit("data", "    at handler (server.js:10:5)\n");
    await vi.advanceTimersByTimeAsync(10);
    await runtime.stop();

    const lineEvents = eventsOfType(events, "lines");
    expect(lineEvents.map((event) => event.rows.length)).toEqual([1, 0]);
    expect(lineEvents[1]?.lines).toEqual(["    at handler (server.js:10:5)"]);
    expect(lineEvents[1]?.state.rows).toHaveLength(1);
    expect(lineEvents[1]?.state.rows[0]?.message).toContain("request failed");
    expect(lineEvents[1]?.state.rows[0]?.message).toContain("at handler (server.js:10:5)");
  });

  it("masks credentials in stream failure messages and stamps events with the injected clock", async () => {
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0, now: () => fixedNow },
      {
        ...streamingDependencies(discoverAlways([alpha]), new Map()),
        spawnLogStreamFromTarget: (): LogStreamHandle => {
          throw new Error(`cf logs failed for ${session.email} using ${session.password}`);
        },
      },
    );
    const events = collectEvents(runtime);
    runtime.setSession({ ...session });

    await runtime.start();
    await runtime.stop();

    expect(eventsOfType(events, "discovery").map((event) => event.at)).toEqual([fixedNow.toISOString()]);
    const streamStates = eventsOfType(events, "stream-state").map((event) => event.streamState);
    expect(streamStates).toContainEqual({
      status: "error",
      message: "cf logs failed for *** using ***",
      updatedAt: fixedNow.toISOString(),
    });
    expect(JSON.stringify(streamStates)).not.toContain(session.password);
  });

  it("retries a failing stream after retryInitialMs and caps the backoff at retryMaxMs", async () => {
    const spawnLogStreamFromTarget = vi.fn((): LogStreamHandle => {
      throw new Error("cf logs failed");
    });
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0, retryInitialMs: 100, retryMaxMs: 150 },
      { ...streamingDependencies(discoverAlways([alpha]), new Map()), spawnLogStreamFromTarget },
    );
    runtime.setSession({ ...session });

    await runtime.start();
    const attempts: number[] = [spawnLogStreamFromTarget.mock.calls.length];
    for (const stepMs of [99, 1, 149, 1, 150]) {
      await vi.advanceTimersByTimeAsync(stepMs);
      attempts.push(spawnLogStreamFromTarget.mock.calls.length);
    }
    await runtime.stop();

    expect(attempts).toEqual([1, 1, 2, 2, 3, 4]);
  });

  it("keeps at most logLimit rows per app", async () => {
    const handles = new Map<string, FakeStreamHandle>();
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0, flushIntervalMs: 10, logLimit: 2 },
      streamingDependencies(discoverAlways([alpha]), handles),
    );
    const events = collectEvents(runtime);
    runtime.setSession({ ...session });

    await runtime.start();
    handles
      .get("alpha")
      ?.fake.stdout.emit(
        "data",
        [streamLine(40, "one"), streamLine(41, "two"), streamLine(42, "three"), ""].join("\n"),
      );
    await vi.advanceTimersByTimeAsync(10);
    await runtime.stop();

    const [linesEvent] = eventsOfType(events, "lines");
    expect(linesEvent?.lines).toHaveLength(3);
    expect(linesEvent?.state.rows.map((row) => row.message)).toEqual(["two", "three"]);
  });

  it("masks credentials in persisted stream appends and in listed app states", async () => {
    const persistSnapshot = vi.fn(
      async (input: PersistSnapshotInput): Promise<LogStoreEntry> => ({
        key: input.key,
        rawText: input.rawText,
        fetchedAt: input.fetchedAt ?? "",
        updatedAt: input.fetchedAt ?? "",
        rowCount: input.rows.length,
        truncated: false,
      }),
    );
    const handles = new Map<string, FakeStreamHandle>();
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0, flushIntervalMs: 10, persistStreamAppends: true, extraSecrets: ["tok-42"] },
      { ...streamingDependencies(discoverAlways([alpha]), handles), persistSnapshot },
    );
    runtime.setSession({ ...session });

    await runtime.start();
    handles
      .get("alpha")
      ?.fake.stdout.emit("data", `${streamLine(40, "login user@example.com secret tok-42")}\n`);
    await vi.advanceTimersByTimeAsync(10);
    const states = runtime.listAppStates();
    await runtime.stop();

    const maskedLine = streamLine(40, "login *** *** ***");
    expect(persistSnapshot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        key: { apiEndpoint: session.apiEndpoint, org: session.org, space: session.space, app: "alpha" },
        rawText: maskedLine,
        rows: [expect.objectContaining({ message: "login *** *** ***" })],
      }),
    );
    expect(JSON.stringify(persistSnapshot.mock.calls)).not.toMatch(/user@example\.com|secret|tok-42/);
    expect(states.map((state) => [state.appName, state.rawText])).toEqual([["alpha", maskedLine]]);
  });

  it("stops delivering events to a listener after it unsubscribes", async () => {
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0 },
      streamingDependencies(discoverAlways([alpha]), new Map()),
    );
    const kept = collectEvents(runtime);
    const dropped: CfTailEvent[] = [];
    const unsubscribe = runtime.subscribe((event) => {
      dropped.push(event);
    });
    unsubscribe();
    runtime.setSession({ ...session });

    await runtime.start();
    await runtime.stop();

    expect(kept.map((event) => event.type)).toContain("discovery");
    expect(dropped).toEqual([]);
  });
});
