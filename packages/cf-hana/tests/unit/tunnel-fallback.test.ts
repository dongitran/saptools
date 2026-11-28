import { EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as cf from "../../src/cf.js";
import {
  DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS,
  DEFAULT_TUNNEL_FALLBACK_BUDGET_MS,
} from "../../src/config.js";
import { CfHanaError, QueryError } from "../../src/errors.js";
import * as cacheModule from "../../src/tunnel/cache.js";
import { claimEstablishing, readTunnelCacheEntry, tunnelCacheKey } from "../../src/tunnel/cache.js";
import type { TunnelCacheOptions } from "../../src/tunnel/cache.js";
import { connectWithTunnelFallback } from "../../src/tunnel/fallback.js";
import type { TunnelFallbackConfig, TunnelFallbackOverrides } from "../../src/tunnel/fallback.js";
import { allocateLocalPort } from "../../src/tunnel/process.js";
import type { SpawnTunnelProcessFn, TunnelChildProcess } from "../../src/tunnel/process.js";

import { FakeHanaDriver } from "./fixtures/fake-driver.js";
import { sampleConnectionConfig } from "./fixtures/samples.js";

class FakeChild extends EventEmitter implements TunnelChildProcess {
  constructor(readonly pid: number | undefined) {
    super();
  }
  unref(): void {
    // no-op for tests
  }
}

interface FakeSpawnCall {
  readonly command: string;
  readonly args: readonly string[];
}

function fakeSpawnProcess(
  child: TunnelChildProcess,
): { readonly spawnProcess: SpawnTunnelProcessFn; readonly calls: FakeSpawnCall[] } {
  const calls: FakeSpawnCall[] = [];
  const spawnProcess: SpawnTunnelProcessFn = (command, args) => {
    calls.push({ command, args: [...args] });
    return child;
  };
  return { spawnProcess, calls };
}

async function tempRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "cf-hana-tunnel-fallback-"));
}

function cacheOverrides(root: string, extra: Partial<TunnelCacheOptions> = {}): TunnelCacheOptions {
  return {
    saptoolsRoot: root,
    isProcessAlive: () => true,
    probePort: () => Promise.resolve(true),
    // Fake pids must never reach a real kill unless a test says they are tunnels.
    isTunnelProcess: () => false,
    ...extra,
  };
}

function connectivityError(message = "Could not connect to any host: [ host:443 - refused ]"): CfHanaError {
  return new CfHanaError("CONNECTION", `Failed to connect to HANA: ${message}`, {
    cause: Object.assign(new Error(message), { code: "EHDBOPENCONN" }),
  });
}

function privilegeError(): QueryError {
  return new QueryError("insufficient privilege: not authorized", { databaseCode: 258 });
}

function ambientConfig(overrides: Partial<TunnelFallbackConfig> = {}): TunnelFallbackConfig {
  return sampleConnectionConfig({ selectorSource: "ambient", ...overrides });
}

function successOverrides(root: string, pid = 4242, port = 39100): TunnelFallbackOverrides {
  const child = new FakeChild(pid);
  const { spawnProcess } = fakeSpawnProcess(child);
  return {
    cache: cacheOverrides(root),
    process: {
      spawnProcess,
      probePort: () => Promise.resolve(true),
      allocatePort: () => Promise.resolve(port),
      // A discarded fake tunnel must never signal whatever real process has its pid.
      killProcess: () => undefined,
    },
  };
}

beforeEach(() => {
  // Every test here uses an ambient selector; candidate discovery would
  // otherwise shell out to a real `cf apps` binary. An empty table is fine -
  // these tests only need the target app itself as a candidate.
  vi.spyOn(cf, "cfAppsDirect").mockResolvedValue("name   requested state\n");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("connectWithTunnelFallback: direct path (auto mode)", () => {
  it("calls driver.connect exactly once, with only its timeout bounded, and never touches the tunnel machinery on success", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    let statusCalls = 0;

    const connection = await connectWithTunnelFallback(
      driver,
      { ...config, onTunnelStatus: () => { statusCalls += 1; } },
      { cache: cacheOverrides(root) },
    );

    expect(connection).toBeDefined();
    expect(driver.connectCalls).toEqual([
      {
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        schema: config.schema,
        certificate: config.certificate,
        // config.connectTimeoutMs (30s) exceeds the tunnel-candidate ceiling
        // (15s), so the direct attempt's own timeout is capped to it - see
        // the dedicated "direct-connect timeout bound" tests below.
        connectTimeoutMs: DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS,
      },
    ]);
    expect(statusCalls).toBe(0);
    await expect(readTunnelCacheEntry(config.host, cacheOverrides(root))).resolves.toBeUndefined();
  });

  it("rethrows a non-connectivity direct failure immediately, without attempting discovery", async () => {
    const driver = new FakeHanaDriver();
    driver.connectError = privilegeError();
    const root = await tempRoot();

    await expect(
      connectWithTunnelFallback(driver, ambientConfig(), { cache: cacheOverrides(root) }),
    ).rejects.toBeInstanceOf(QueryError);
    expect(driver.connectCalls).toHaveLength(1);
  });

  it("falls back to a tunnel on a classified connectivity failure and rewrites host/port/servername", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError());
    const root = await tempRoot();
    const config = ambientConfig();

    const connection = await connectWithTunnelFallback(driver, config, successOverrides(root));

    expect(connection).toBeDefined();
    expect(driver.connectCalls).toHaveLength(2);
    expect(driver.connectCalls[0]).toMatchObject({ host: config.host, port: config.port });
    expect(driver.connectCalls[1]).toMatchObject({
      host: "127.0.0.1",
      port: 39100,
      servername: config.host,
    });
    const cached = await readTunnelCacheEntry(config.host, cacheOverrides(root));
    expect(cached).toMatchObject({ status: "ready", localPort: 39100, pid: 4242 });
  });

  it("evicts the cache and continues to fresh discovery when a reused tunnel fails connectivity-shaped", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();

    // Prime the cache with a real, working tunnel first.
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, config, successOverrides(root, 4242, 39100));
    expect(driver.connectCalls).toHaveLength(2); // direct (failed), tunneled@39100 (succeeded)

    // Now poison it: the cached tunnel's reuse fails, and so does this call's
    // own fresh direct attempt - forcing it through candidate discovery again.
    // reuse of the cached tunnel fails, then this call's own direct attempt also fails
    driver.connectErrors.push(connectivityError(), connectivityError());
    const connection = await connectWithTunnelFallback(
      driver,
      config,
      successOverrides(root, 5555, 39200),
    );

    expect(connection).toBeDefined();
    const secondCallCalls = driver.connectCalls.slice(2);
    expect(secondCallCalls).toHaveLength(3);
    expect(secondCallCalls[0]).toMatchObject({ host: "127.0.0.1", port: 39100 }); // reuse (failed)
    expect(secondCallCalls[1]).toMatchObject({ host: config.host }); // direct (failed)
    expect(secondCallCalls[2]).toMatchObject({ host: "127.0.0.1", port: 39200 }); // fresh tunnel (ok)
    const cached = await readTunnelCacheEntry(config.host, cacheOverrides(root));
    expect(cached).toMatchObject({ localPort: 39200 });
  });

  it("stops the process of a reused tunnel whose connection fails instead of leaving it untracked", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, config, successOverrides(root, 4242, 39100));

    // The reuse through 39100 fails, then the direct attempt fails too.
    driver.connectErrors.push(connectivityError(), connectivityError());
    const killProcess = vi.fn();
    const isTunnelProcess = vi.fn(() => true);
    await connectWithTunnelFallback(driver, config, {
      cache: cacheOverrides(root, { killProcess, isTunnelProcess }),
      process: successOverrides(root, 5555, 39200).process ?? {},
    });

    expect(isTunnelProcess).toHaveBeenCalledWith(4242, 39100, config.host);
    expect(killProcess).toHaveBeenCalledWith(4242);
    expect(killProcess).not.toHaveBeenCalledWith(5555);
  });

  it("caches the tunnel and rethrows immediately when the retry fails non-connectivity-shaped", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError(), privilegeError());
    const root = await tempRoot();
    const config = ambientConfig();

    await expect(
      connectWithTunnelFallback(driver, config, successOverrides(root)),
    ).rejects.toBeInstanceOf(QueryError);

    const cached = await readTunnelCacheEntry(config.host, cacheOverrides(root));
    expect(cached).toMatchObject({ status: "ready", localPort: 39100 });
  });

  it("rethrows the original direct-connection error once every candidate is exhausted", async () => {
    const driver = new FakeHanaDriver();
    const direct = connectivityError("direct failure");
    driver.connectError = direct; // every attempt fails, including through any tunnel
    const root = await tempRoot();
    const child = new FakeChild(undefined);
    // Scheduled from inside the mock itself (not at the top level of the
    // test) so it is guaranteed to fire after spawnTunnel's synchronous
    // listener attachment, regardless of how many other async hops (mocked
    // cfAppsDirect, withScopedCfSession, ...) precede this call.
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };

    const rejection = connectWithTunnelFallback(driver, ambientConfig(), {
      cache: cacheOverrides(root),
      process: { spawnProcess, probePort: () => Promise.resolve(false), allocatePort: () => Promise.resolve(39999) },
    });

    await expect(rejection).rejects.toBe(direct);
  });
});

describe("connectWithTunnelFallback: candidate discovery ordering and budget", () => {
  it("tries the target app before ever calling cf apps for candidate discovery", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError());
    const root = await tempRoot();
    const config = ambientConfig();
    const cfAppsSpy = vi.spyOn(cf, "cfAppsDirect").mockResolvedValue("name   requested state\n");

    const connection = await connectWithTunnelFallback(driver, config, successOverrides(root));

    expect(connection).toBeDefined();
    expect(cfAppsSpy).not.toHaveBeenCalled();
  });

  it("bounds cf apps discovery to the remaining shared deadline instead of retrying a slow call", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError());
    const root = await tempRoot();
    const config = ambientConfig();
    const cfAppsSpy = vi.spyOn(cf, "cfAppsDirect").mockResolvedValue("name   requested state\n");

    const child = new FakeChild(undefined);
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      // The lone known candidate (the target app) fails fast, forcing the
      // loop into discovery - scheduled from inside the mock itself so it
      // fires after spawnTunnel's own synchronous listener attachment.
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };

    await connectWithTunnelFallback(driver, config, {
      cache: cacheOverrides(root),
      process: {
        spawnProcess,
        probePort: () => Promise.resolve(false),
        allocatePort: () => Promise.resolve(39_500),
      },
    }).catch(() => {
      // Total exhaustion is expected here; only the discovery call itself is under test.
    });

    expect(cfAppsSpy).toHaveBeenCalledTimes(1);
    const timeoutArg = cfAppsSpy.mock.calls[0]?.[0];
    expect(timeoutArg).toBeDefined();
    expect(timeoutArg).toBeGreaterThan(0);
    expect(timeoutArg).toBeLessThanOrEqual(DEFAULT_TUNNEL_FALLBACK_BUDGET_MS);
  });
});

describe("connectWithTunnelFallback: candidate failure diagnostics", () => {
  it("surfaces a failed candidate's stderr tail via onTunnelStatus", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError());
    const root = await tempRoot();
    const config = ambientConfig();
    const statusMessages: string[] = [];

    const child = new FakeChild(undefined);
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args, options) => {
      const { stdio } = options;
      if (Array.isArray(stdio) && typeof stdio[2] === "number") {
        writeSync(stdio[2], "You are not authorized to perform the requested action\n");
      }
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };

    await connectWithTunnelFallback(
      driver,
      {
        ...config,
        onTunnelStatus: (message) => {
          statusMessages.push(message);
        },
      },
      {
        cache: cacheOverrides(root),
        process: {
          spawnProcess,
          probePort: () => Promise.resolve(false),
          allocatePort: () => Promise.resolve(39_600),
        },
      },
    ).catch(() => {
      // Total exhaustion is expected here; only the diagnostic is under test.
    });

    expect(
      statusMessages.some(
        (message) =>
          message.includes(`tunnel via ${config.appName} failed`) &&
          message.includes("not authorized"),
      ),
    ).toBe(true);
  });
});

describe("connectWithTunnelFallback: establishment follower does not stall on a stuck leader", () => {
  it("bounds the wait for another process's establishment to the per-candidate ceiling, not the full shared deadline", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError());
    const root = await tempRoot();
    const config = ambientConfig();
    const cacheOptions = cacheOverrides(root);

    // Another process has already claimed "establishing" for this host, so
    // claimEstablishing hands this invocation "wait" - exactly the path
    // under test. waitForEstablishment is spied purely to inspect what
    // deadline tryCandidate computes and passes to it.
    //
    // What this test deliberately does NOT prove: that a subsequent
    // candidate actually benefits from the bound. Since the tunnel cache
    // is keyed by host (not by candidate app - see cache.ts), a later
    // candidate's own claimEstablishing call contends for the exact same
    // marker, not an independent one; it only gets a materially different
    // outcome than an identical wait would if the marker's owner pid has
    // died in the meantime (claimEstablishing's staleness check reclaims a
    // dead-owner marker immediately, regardless of age). Proving that case
    // end-to-end needs waitForEstablishment to faithfully honor the
    // deadline argument (a bare mockResolvedValue(undefined) can't
    // distinguish "the bound is computed correctly" from "the bound
    // achieves nothing downstream", since both resolve before any real
    // deadline check would fire) combined with fake timers - attempted and
    // abandoned here: claimEstablishing/reapStaleAndCrossOrgTunnels's real
    // filesystem I/O does not reliably interleave with
    // vi.advanceTimersByTimeAsync/runAllTimersAsync, and the attempt
    // reliably hung instead of completing. The benefit is real (bounding
    // a wait that would otherwise poll until the entire shared deadline is
    // spent, regardless of whether the reason it's stuck is even still
    // relevant, is strictly better than not bounding it) but is currently
    // verified by code reading and manual reasoning, not by an automated
    // test of the full reclaim path.
    await claimEstablishing(
      config.host,
      555_555,
      { apiEndpoint: config.apiEndpoint, orgName: config.orgName },
      cacheOptions,
    );
    const waitSpy = vi
      .spyOn(cacheModule, "waitForEstablishment")
      .mockResolvedValue(undefined);

    await connectWithTunnelFallback(driver, config, { cache: cacheOptions }).catch(() => {
      // Total exhaustion is an expected outcome of this setup; only the
      // deadline bound passed to waitForEstablishment is under test.
    });

    expect(waitSpy).toHaveBeenCalled();
    const boundedDeadline = waitSpy.mock.calls[0]?.[1];
    expect(boundedDeadline).toBeDefined();
    expect((boundedDeadline ?? 0) - Date.now()).toBeLessThanOrEqual(
      DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS + 50,
    );
  });
});

describe("connectWithTunnelFallback: unattributed post-connect failures are not cached as ready", () => {
  it("evicts a freshly-established tunnel whose post-connect setup fails with no databaseCode/sqlState", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError(), new QueryError("connection reset"));
    const root = await tempRoot();
    const config = ambientConfig();

    // Without this fix, finalizeCandidateConnection's catch would treat the
    // QueryError as non-connectivity-shaped, cache the dead tunnel as ready
    // anyway, and rethrow it directly. With the fix, this candidate is
    // evicted instead, discovery is exhausted (the fake `cf apps` table has
    // nothing else), and the *original* direct-connect error surfaces.
    await expect(
      connectWithTunnelFallback(driver, config, successOverrides(root)),
    ).rejects.not.toBeInstanceOf(QueryError);

    const cached = await readTunnelCacheEntry(config.host, cacheOverrides(root));
    expect(cached).toBeUndefined();
  });

  it("evicts a reused cached tunnel whose post-connect setup fails with no databaseCode/sqlState, falling through to a fresh one", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, config, successOverrides(root, 4242, 39100));

    // reuse's own post-connect setup fails, then this call's own direct attempt also fails
    driver.connectErrors.push(new QueryError("connection reset"), connectivityError());
    const connection = await connectWithTunnelFallback(
      driver,
      config,
      successOverrides(root, 5555, 39200),
    );

    expect(connection).toBeDefined();
    const secondCallCalls = driver.connectCalls.slice(2);
    expect(secondCallCalls).toHaveLength(3);
    expect(secondCallCalls[0]).toMatchObject({ host: "127.0.0.1", port: 39100 }); // reuse (failed, unattributed)
    expect(secondCallCalls[1]).toMatchObject({ host: config.host }); // direct (failed)
    expect(secondCallCalls[2]).toMatchObject({ host: "127.0.0.1", port: 39200 }); // fresh tunnel (ok)
    const cached = await readTunnelCacheEntry(config.host, cacheOverrides(root));
    expect(cached).toMatchObject({ localPort: 39200 });
  });
});

describe("connectWithTunnelFallback: direct-connect timeout bound", () => {
  it("caps the direct attempt's connectTimeoutMs to the tunnel-candidate ceiling when the configured value is larger", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig({ connectTimeoutMs: 60_000 });

    await connectWithTunnelFallback(driver, config, { cache: cacheOverrides(root) });

    expect(driver.connectCalls[0]).toMatchObject({
      connectTimeoutMs: DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS,
    });
  });

  it("leaves a configured connectTimeoutMs unchanged when it is already at or below the ceiling", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig({ connectTimeoutMs: 5_000 });

    await connectWithTunnelFallback(driver, config, { cache: cacheOverrides(root) });

    expect(driver.connectCalls[0]).toMatchObject({ connectTimeoutMs: 5_000 });
  });
});

describe("connectWithTunnelFallback: shortened direct timeout", () => {
  function connectTimeoutError(ms: number): CfHanaError {
    return new CfHanaError("TIMEOUT", `HANA connection timed out after ${String(ms)}ms`);
  }

  interface ProbeCall {
    readonly host: string;
    readonly port: number;
    readonly certificate: string;
    readonly timeoutMs: number;
  }

  function probeRecorder(reachable: boolean): {
    readonly probe: (host: string, port: number, certificate: string, timeoutMs: number) => Promise<boolean>;
    readonly calls: ProbeCall[];
  } {
    const calls: ProbeCall[] = [];
    return {
      probe: (host, port, certificate, timeoutMs) => {
        calls.push({ host, port, certificate, timeoutMs });
        return Promise.resolve(reachable);
      },
      calls,
    };
  }

  it("rethrows without any SSH tunnel when the host completes a TLS handshake", async () => {
    const driver = new FakeHanaDriver();
    const timeout = connectTimeoutError(300);
    driver.connectErrors.push(timeout);
    const root = await tempRoot();
    const child = new FakeChild(4242);
    const { spawnProcess, calls: spawnCalls } = fakeSpawnProcess(child);
    const reachability = probeRecorder(true);
    const statuses: string[] = [];
    const config = ambientConfig({
      connectTimeoutMs: 300,
      onTunnelStatus: (message) => {
        statuses.push(message);
      },
    });

    await expect(
      connectWithTunnelFallback(driver, config, {
        cache: cacheOverrides(root),
        process: { spawnProcess, allocatePort: () => Promise.resolve(39100) },
        reachability: reachability.probe,
      }),
    ).rejects.toBe(timeout);

    expect(driver.connectCalls).toHaveLength(1);
    expect(spawnCalls).toEqual([]);
    expect(cf.cfAppsDirect).not.toHaveBeenCalled();
    expect(reachability.calls).toEqual([
      { host: config.host, port: config.port, certificate: config.certificate, timeoutMs: 3_000 },
    ]);
    expect(statuses.join("\n")).toContain("skipped the SSH tunnel fallback");
    expect(statuses.join("\n")).toContain("ran out during connection setup");
    expect(statuses.join("\n")).toContain("--tunnel");
  });

  it.each([
    [DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS, false],
    [DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS - 1, true],
  ])("probes only below the timeout that keeps the fallback (connectTimeoutMs %i -> probed %s)", async (
    connectTimeoutMs,
    probed,
  ) => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectTimeoutError(connectTimeoutMs));
    const root = await tempRoot();
    const reachability = probeRecorder(false);

    const connection = await connectWithTunnelFallback(driver, ambientConfig({ connectTimeoutMs }), {
      ...successOverrides(root),
      reachability: reachability.probe,
    });

    expect(connection).toBeDefined();
    expect(reachability.calls).toHaveLength(probed ? 1 : 0);
  });

  it("still falls back to a tunnel when the host does not complete a TLS handshake either", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectTimeoutError(300));
    const root = await tempRoot();
    const reachability = probeRecorder(false);
    const config = ambientConfig({ connectTimeoutMs: 300 });

    const connection = await connectWithTunnelFallback(driver, config, {
      ...successOverrides(root),
      reachability: reachability.probe,
    });

    expect(connection).toBeDefined();
    expect(reachability.calls).toHaveLength(1);
    expect(driver.connectCalls[1]).toMatchObject({ host: "127.0.0.1", servername: config.host });
  });

  it("keeps the default behavior: a timeout at the full direct budget goes straight to the tunnel", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectTimeoutError(DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS));
    const root = await tempRoot();
    const reachability = probeRecorder(true);

    const connection = await connectWithTunnelFallback(driver, ambientConfig({ connectTimeoutMs: 60_000 }), {
      ...successOverrides(root),
      reachability: reachability.probe,
    });

    expect(connection).toBeDefined();
    expect(reachability.calls).toEqual([]);
    expect(driver.connectCalls).toHaveLength(2);
  });

  it("probes with a real TLS handshake by default, so a host that does not answer goes to the tunnel", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectTimeoutError(300));
    const root = await tempRoot();
    const closedPort = await allocateLocalPort();
    const config = ambientConfig({ host: "localhost", port: closedPort, connectTimeoutMs: 300 });

    const connection = await connectWithTunnelFallback(driver, config, successOverrides(root));

    expect(connection).toBeDefined();
    expect(driver.connectCalls[1]).toMatchObject({ host: "127.0.0.1", port: 39100 });
  });

  it("does not probe a refused connection, which already proves the host is unreachable directly", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError());
    const root = await tempRoot();
    const reachability = probeRecorder(true);

    const connection = await connectWithTunnelFallback(driver, ambientConfig({ connectTimeoutMs: 300 }), {
      ...successOverrides(root),
      reachability: reachability.probe,
    });

    expect(connection).toBeDefined();
    expect(reachability.calls).toEqual([]);
  });
});

interface TunnelProbeCall {
  readonly localPort: number;
  readonly servername: string;
  readonly certificate: string;
  readonly timeoutMs: number;
}

function tunnelProbeRecorder(answers: boolean): {
  readonly probe: NonNullable<TunnelFallbackOverrides["tunnelReachability"]>;
  readonly calls: TunnelProbeCall[];
} {
  const calls: TunnelProbeCall[] = [];
  return {
    probe: (localPort, servername, certificate, timeoutMs) => {
      calls.push({ localPort, servername, certificate, timeoutMs });
      return Promise.resolve(answers);
    },
    calls,
  };
}

function shortTimeout(ms: number): CfHanaError {
  return new CfHanaError("TIMEOUT", `HANA connection timed out after ${String(ms)}ms`);
}

describe("connectWithTunnelFallback: cached tunnel and a shortened timeout", () => {
  async function primedCache(driver: FakeHanaDriver, root: string, config: TunnelFallbackConfig): Promise<void> {
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, config, successOverrides(root, 4242, 39100));
  }

  it("keeps a cached tunnel that still answers, and names it with --timeout and --refresh-tunnel", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    await primedCache(driver, root, config);
    const timeout = shortTimeout(300);
    driver.connectErrors.push(timeout); // reuse through 39100 runs out of the shortened timeout
    const killProcess = vi.fn();
    const tunnelProbe = tunnelProbeRecorder(true);

    const error: unknown = await connectWithTunnelFallback(driver, { ...config, connectTimeoutMs: 300 }, {
      cache: cacheOverrides(root, { killProcess, isTunnelProcess: () => true }),
      process: successOverrides(root, 5555, 39200).process ?? {},
      tunnelReachability: tunnelProbe.probe,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CfHanaError);
    expect(error).toMatchObject({
      code: "TIMEOUT",
      cause: timeout,
      message:
        "HANA connection timed out after 300ms through the cached SSH tunnel via app-demo (127.0.0.1:39100). " +
        "The tunnel still completes a TLS handshake with the host, so the timeout ran out during connection " +
        "setup: raise --timeout, or pass --refresh-tunnel to replace the tunnel.",
    });
    expect(tunnelProbe.calls).toEqual([
      { localPort: 39100, servername: config.host, certificate: config.certificate, timeoutMs: 5_000 },
    ]);
    expect(killProcess).not.toHaveBeenCalled();
    expect(driver.connectCalls).toHaveLength(3); // priming direct + tunnel, then the reuse alone
    await expect(readTunnelCacheEntry(config.host, cacheOverrides(root))).resolves.toMatchObject({
      localPort: 39100,
      pid: 4242,
    });
  });

  it("retires a cached tunnel that no longer answers and connects directly in auto mode", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    await primedCache(driver, root, config);
    driver.connectErrors.push(shortTimeout(5000)); // the reuse hangs; the direct attempt then succeeds
    const killProcess = vi.fn();
    const isTunnelProcess = vi.fn(() => true);
    const { spawnProcess, calls: spawnCalls } = fakeSpawnProcess(new FakeChild(5555));

    const connection = await connectWithTunnelFallback(driver, { ...config, connectTimeoutMs: 5000 }, {
      cache: cacheOverrides(root, { killProcess, isTunnelProcess }),
      process: { spawnProcess },
      tunnelReachability: tunnelProbeRecorder(false).probe,
    });

    expect(connection).toBeDefined();
    expect(isTunnelProcess).toHaveBeenCalledWith(4242, 39100, config.host);
    expect(killProcess).toHaveBeenCalledWith(4242);
    expect(driver.connectCalls.slice(2)).toEqual([
      expect.objectContaining({ host: "127.0.0.1", port: 39100 }),
      expect.objectContaining({ host: config.host, port: config.port, connectTimeoutMs: 5000 }),
    ]);
    expect(spawnCalls).toEqual([]);
    await expect(readTunnelCacheEntry(config.host, cacheOverrides(root))).resolves.toBeUndefined();
  });

  it("retires a cached tunnel that no longer answers and opens a fresh one with --tunnel", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    await primedCache(driver, root, config);
    driver.connectErrors.push(shortTimeout(5000)); // the reuse hangs; the fresh tunnel then works
    const killProcess = vi.fn();

    const connection = await connectWithTunnelFallback(
      driver,
      { ...config, tunnelMode: "always", connectTimeoutMs: 5000 },
      {
        ...successOverrides(root, 5555, 39200),
        cache: cacheOverrides(root, { killProcess, isTunnelProcess: () => true }),
        tunnelReachability: tunnelProbeRecorder(false).probe,
      },
    );

    expect(connection).toBeDefined();
    expect(killProcess).toHaveBeenCalledWith(4242);
    expect(driver.connectCalls.slice(2)).toEqual([
      expect.objectContaining({ host: "127.0.0.1", port: 39100 }),
      expect.objectContaining({ host: "127.0.0.1", port: 39200 }),
    ]);
    await expect(readTunnelCacheEntry(config.host, cacheOverrides(root))).resolves.toMatchObject({
      localPort: 39200,
      pid: 5555,
    });
  });

  it("asks a cached tunnel with a real TLS handshake by default", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    const closedPort = await allocateLocalPort();
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, config, successOverrides(root, 4242, closedPort));
    driver.connectErrors.push(shortTimeout(5000));

    const connection = await connectWithTunnelFallback(driver, { ...config, connectTimeoutMs: 5000 }, {
      cache: cacheOverrides(root),
    });

    expect(connection).toBeDefined();
    expect(driver.connectCalls.at(-1)).toMatchObject({ host: config.host, port: config.port });
    await expect(readTunnelCacheEntry(config.host, cacheOverrides(root))).resolves.toBeUndefined();
  });
});

describe("connectWithTunnelFallback: a new tunnel and a shortened timeout", () => {
  it("keeps a new tunnel that answers, rethrows the timeout and tries no other app", async () => {
    const driver = new FakeHanaDriver();
    const timeout = shortTimeout(300);
    driver.connectErrors.push(timeout); // the connection through the fresh tunnel runs out
    const root = await tempRoot();
    const killProcess = vi.fn();
    const { spawnProcess, calls: spawnCalls } = fakeSpawnProcess(new FakeChild(4242));
    const tunnelProbe = tunnelProbeRecorder(true);
    const config = ambientConfig({ tunnelMode: "always", connectTimeoutMs: 300 });

    const error: unknown = await connectWithTunnelFallback(driver, config, {
      cache: cacheOverrides(root, { killProcess }),
      process: {
        spawnProcess,
        probePort: () => Promise.resolve(true),
        allocatePort: () => Promise.resolve(39100),
        killProcess,
      },
      tunnelReachability: tunnelProbe.probe,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CfHanaError);
    expect(error).toMatchObject({
      code: "TIMEOUT",
      cause: timeout,
      message:
        "HANA connection timed out after 300ms through a new SSH tunnel via app-demo (127.0.0.1:39100). " +
        "The tunnel completes a TLS handshake with the host, so the timeout ran out during connection " +
        "setup: raise --timeout. The tunnel is kept for the next run.",
    });
    expect(tunnelProbe.calls).toEqual([
      { localPort: 39100, servername: config.host, certificate: config.certificate, timeoutMs: 5_000 },
    ]);
    expect(spawnCalls).toHaveLength(1);
    expect(cf.cfAppsDirect).not.toHaveBeenCalled();
    expect(killProcess).not.toHaveBeenCalled();
    await expect(readTunnelCacheEntry(config.host, cacheOverrides(root))).resolves.toMatchObject({
      status: "ready",
      app: "app-demo",
      localPort: 39100,
      pid: 4242,
    });
  });

  it("stops at the first answering tunnel in auto mode too, after a direct timeout", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(shortTimeout(300), shortTimeout(300)); // direct, then through the tunnel
    const root = await tempRoot();
    const { spawnProcess, calls: spawnCalls } = fakeSpawnProcess(new FakeChild(4242));

    const error: unknown = await connectWithTunnelFallback(driver, ambientConfig({ connectTimeoutMs: 300 }), {
      cache: cacheOverrides(root),
      process: { spawnProcess, probePort: () => Promise.resolve(true), allocatePort: () => Promise.resolve(39100) },
      reachability: () => Promise.resolve(false),
      tunnelReachability: tunnelProbeRecorder(true).probe,
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "TIMEOUT", message: expect.stringContaining("through a new SSH tunnel") });
    expect(spawnCalls).toHaveLength(1);
    expect(cf.cfAppsDirect).not.toHaveBeenCalled();
  });

  it("discards a new tunnel that does not answer either and moves on, as before", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(shortTimeout(300));
    const root = await tempRoot();
    const killProcess = vi.fn();
    const { spawnProcess } = fakeSpawnProcess(new FakeChild(4242));

    const error: unknown = await connectWithTunnelFallback(
      driver,
      ambientConfig({ tunnelMode: "always", connectTimeoutMs: 300 }),
      {
        cache: cacheOverrides(root),
        process: {
          spawnProcess,
          probePort: () => Promise.resolve(true),
          allocatePort: () => Promise.resolve(39100),
          killProcess,
        },
        tunnelReachability: tunnelProbeRecorder(false).probe,
      },
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "CONNECTION", message: expect.stringContaining("(tried: app-demo)") });
    expect(killProcess).toHaveBeenCalledWith(4242);
    expect(cf.cfAppsDirect).toHaveBeenCalledTimes(1);
    await expect(readTunnelCacheEntry("hana.example.internal", cacheOverrides(root))).resolves.toBeUndefined();
  });

  it("does not ask a new tunnel when the timeout was not shortened", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(shortTimeout(60_000));
    const root = await tempRoot();
    const tunnelProbe = tunnelProbeRecorder(true);

    await connectWithTunnelFallback(driver, ambientConfig({ tunnelMode: "always", connectTimeoutMs: 60_000 }), {
      ...successOverrides(root),
      tunnelReachability: tunnelProbe.probe,
    }).catch(() => {
      // Exhaustion is expected; only whether the tunnel was asked is under test.
    });

    expect(tunnelProbe.calls).toEqual([]);
  });
});

describe("connectWithTunnelFallback: raised tunnel ceiling", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("does not probe when the caller kept the default timeout, even with a ceiling above it", async () => {
    vi.stubEnv("CF_HANA_TUNNEL_CANDIDATE_TIMEOUT_MS", "61000");
    vi.resetModules();
    const freshCf = await import("../../src/cf.js");
    vi.spyOn(freshCf, "cfAppsDirect").mockResolvedValue("name   requested state\n");
    const freshErrors = await import("../../src/errors.js");
    const freshFallback = await import("../../src/tunnel/fallback.js");
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(
      new freshErrors.CfHanaError("TIMEOUT", "HANA connection timed out after 60000ms"),
    );
    const root = await tempRoot();
    let probed = false;

    const connection = await freshFallback.connectWithTunnelFallback(
      driver,
      ambientConfig({ connectTimeoutMs: 60_000 }),
      {
        ...successOverrides(root),
        reachability: () => {
          probed = true;
          return Promise.resolve(true);
        },
      },
    );

    expect(connection).toBeDefined();
    expect(probed).toBe(false);
    expect(driver.connectCalls[0]).toMatchObject({ connectTimeoutMs: 60_000 });
    expect(driver.connectCalls[1]).toMatchObject({ host: "127.0.0.1", port: 39100 });
  });
});

describe("connectWithTunnelFallback: always mode", () => {
  it("never attempts a direct connection", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig({ tunnelMode: "always" });

    const connection = await connectWithTunnelFallback(driver, config, successOverrides(root));

    expect(connection).toBeDefined();
    expect(driver.connectCalls).toHaveLength(1);
    expect(driver.connectCalls[0]).toMatchObject({ host: "127.0.0.1", port: 39100 });
  });

  it("throws a clearly-worded exhaustion error (no direct error exists to reuse)", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const child = new FakeChild(undefined);
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };

    await expect(
      connectWithTunnelFallback(driver, ambientConfig({ tunnelMode: "always" }), {
        cache: cacheOverrides(root),
        process: { spawnProcess, probePort: () => Promise.resolve(false), allocatePort: () => Promise.resolve(39998) },
      }),
    ).rejects.toMatchObject({
      code: "CONNECTION",
      message: expect.stringContaining("Could not establish an SSH tunnel"),
    });
  });
});

describe("connectWithTunnelFallback: unusable records and accurate exhaustion", () => {
  function exitingSpawn(): { readonly spawnProcess: SpawnTunnelProcessFn; readonly calls: FakeSpawnCall[] } {
    const calls: FakeSpawnCall[] = [];
    const spawnProcess: SpawnTunnelProcessFn = (command, args) => {
      calls.push({ command, args: [...args] });
      const child = new FakeChild(undefined);
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };
    return { spawnProcess, calls };
  }

  it("tunnels to a host whose record file holds JSON that is no valid record", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig({ tunnelMode: "always" });
    const directory = join(root, "cf-hana", "tunnel");
    await mkdir(directory, { recursive: true });
    const recordPath = join(directory, `${tunnelCacheKey(config.host)}.json`);
    await writeFile(recordPath, "{}\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(recordPath, old, old);

    const connection = await connectWithTunnelFallback(driver, config, successOverrides(root));

    expect(connection).toBeDefined();
    expect(driver.connectCalls).toEqual([expect.objectContaining({ host: "127.0.0.1", port: 39100 })]);
    await expect(readTunnelCacheEntry(config.host, cacheOverrides(root))).resolves.toMatchObject({
      status: "ready",
      localPort: 39100,
    });
  });

  it("names only the apps an SSH forward was opened through", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const { spawnProcess, calls } = exitingSpawn();

    const error: unknown = await connectWithTunnelFallback(driver, ambientConfig({ tunnelMode: "always" }), {
      cache: cacheOverrides(root),
      process: { spawnProcess, probePort: () => Promise.resolve(false), allocatePort: () => Promise.resolve(39997) },
    }).catch((caught: unknown) => caught);

    expect(calls).toHaveLength(1);
    expect(error).toMatchObject({
      code: "CONNECTION",
      message: "Could not establish an SSH tunnel to hana.example.internal through any candidate app (tried: app-demo)",
    });
  });

  it("says that no candidate app was tried when another run was establishing the tunnel throughout", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig({ tunnelMode: "always" });
    const cacheOptions = cacheOverrides(root);
    await claimEstablishing(
      config.host,
      555_555,
      { apiEndpoint: config.apiEndpoint, orgName: config.orgName },
      cacheOptions,
    );
    vi.spyOn(cacheModule, "waitForEstablishment").mockResolvedValue(undefined);
    const { spawnProcess, calls } = exitingSpawn();

    const error: unknown = await connectWithTunnelFallback(driver, config, {
      cache: cacheOptions,
      process: { spawnProcess, probePort: () => Promise.resolve(false), allocatePort: () => Promise.resolve(39996) },
    }).catch((caught: unknown) => caught);

    expect(calls).toEqual([]);
    expect(error).toMatchObject({
      code: "CONNECTION",
      message:
        "Could not establish an SSH tunnel to hana.example.internal: no candidate app was tried, because " +
        "another cf-hana run was establishing a tunnel to this host and did not finish in time. Retry, or " +
        "pass --refresh-tunnel to replace its record.",
    });
  });
});

describe("connectWithTunnelFallback: a budget spent before any candidate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("says the budget ran out before any candidate app was tried, instead of listing none", async () => {
    vi.stubEnv("CF_HANA_TUNNEL_FALLBACK_BUDGET_MS", "50");
    vi.resetModules();
    const freshCf = await import("../../src/cf.js");
    vi.spyOn(freshCf, "cfApi").mockResolvedValue(undefined);
    vi.spyOn(freshCf, "cfAuth").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });
    });
    vi.spyOn(freshCf, "cfTargetSpace").mockResolvedValue(undefined);
    const freshFallback = await import("../../src/tunnel/fallback.js");
    const root = await tempRoot();
    const { spawnProcess, calls } = fakeSpawnProcess(new FakeChild(4242));

    const error: unknown = await freshFallback
      .connectWithTunnelFallback(
        new FakeHanaDriver(),
        sampleConnectionConfig({
          tunnelMode: "always",
          selectorSource: "explicit",
          sapCredentials: { email: "user@example.com", password: "secret-value" },
        }),
        { cache: cacheOverrides(root), process: { spawnProcess, allocatePort: () => Promise.resolve(39995) } },
      )
      .catch((caught: unknown) => caught);

    expect(calls).toEqual([]);
    expect(error).toMatchObject({
      code: "CONNECTION",
      message:
        "Could not establish an SSH tunnel to hana.example.internal: the 50ms tunnel budget ran out before " +
        "any candidate app was tried.",
    });
  });
});

describe("connectWithTunnelFallback: cache reuse", () => {
  it("reuses a live cached tunnel immediately, skipping direct and discovery, in auto mode", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, { ...config }, successOverrides(root));

    const second = await connectWithTunnelFallback(driver, config, {
      cache: cacheOverrides(root),
    });

    expect(second).toBeDefined();
    expect(driver.connectCalls).toHaveLength(3); // direct(fail), tunneled(ok), reuse(ok)
    expect(driver.connectCalls[2]).toMatchObject({ host: "127.0.0.1", port: 39100 });
  });

  it("reuses a live cached tunnel immediately in always mode too", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, config, successOverrides(root));

    const second = await connectWithTunnelFallback(driver, ambientConfig({ tunnelMode: "always" }), {
      cache: cacheOverrides(root),
    });

    expect(second).toBeDefined();
    expect(driver.connectCalls).toHaveLength(3); // direct(fail), tunneled(ok), reuse(ok)
  });

  it("reuses the same live tunnel across several sequential connections (pool-wide reuse)", async () => {
    const driver = new FakeHanaDriver();
    driver.connectErrors.push(connectivityError());
    const root = await tempRoot();
    const config = ambientConfig();
    const child = new FakeChild(4242);
    const { spawnProcess, calls: spawnCalls } = fakeSpawnProcess(child);
    const overrides: TunnelFallbackOverrides = {
      cache: cacheOverrides(root),
      process: { spawnProcess, probePort: () => Promise.resolve(true), allocatePort: () => Promise.resolve(39100) },
    };

    await connectWithTunnelFallback(driver, config, overrides);
    await connectWithTunnelFallback(driver, config, overrides);
    await connectWithTunnelFallback(driver, config, overrides);
    await connectWithTunnelFallback(driver, config, overrides);

    const directCalls = driver.connectCalls.filter((p) => p.host === config.host);
    const tunneledCalls = driver.connectCalls.filter((p) => p.host === "127.0.0.1");
    expect(directCalls).toHaveLength(1);
    expect(tunneledCalls).toHaveLength(4);
    expect(spawnCalls).toHaveLength(1);
  });

  it("--refresh-tunnel bypasses a live cached tunnel, establishes a fresh one, and kills the superseded process", async () => {
    const driver = new FakeHanaDriver();
    const root = await tempRoot();
    const config = ambientConfig();
    driver.connectErrors.push(connectivityError()); // priming call's direct attempt fails
    await connectWithTunnelFallback(driver, config, successOverrides(root, 4242, 39100));

    driver.connectErrors.push(connectivityError()); // the refreshed call's own direct attempt also fails
    const killProcess = vi.fn();
    const refreshed = await connectWithTunnelFallback(
      driver,
      { ...config, refreshTunnel: true },
      {
        cache: cacheOverrides(root, { killProcess, isTunnelProcess: () => true }),
        process: successOverrides(root, 9999, 39300).process ?? {},
      },
    );

    expect(refreshed).toBeDefined();
    const tunneledCalls = driver.connectCalls.filter((p) => p.host === "127.0.0.1");
    expect(tunneledCalls).toHaveLength(2);
    expect(tunneledCalls[1]).toMatchObject({ port: 39300 });
    const cached = await readTunnelCacheEntry(config.host, cacheOverrides(root));
    expect(cached).toMatchObject({ localPort: 39300, pid: 9999 });
    // The superseded tunnel's process (pid 4242) must be killed, not leaked.
    expect(killProcess).toHaveBeenCalledWith(4242);
    expect(killProcess).not.toHaveBeenCalledWith(9999);
  });
});
