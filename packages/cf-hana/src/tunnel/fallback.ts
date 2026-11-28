import * as cf from "../cf.js";
import type { CfExecContext } from "../cf.js";
import {
  DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS,
  DEFAULT_TUNNEL_FALLBACK_BUDGET_MS,
  DEFAULT_TUNNEL_KEEPALIVE_SECONDS,
  DEFAULT_TUNNEL_MAX_CANDIDATES,
} from "../config.js";
import type { SapCredentials } from "../config.js";
import type { DriverConnectParams, DriverConnection, HanaDriver } from "../driver/types.js";
import type { SelectorSource } from "../types.js";

import { createCandidateAttempts, exhaustionError } from "./attempts.js";
import type { CandidateAttempts } from "./attempts.js";
import {
  claimEstablishing,
  evictTunnelCache,
  finalizeEstablishingFailed,
  finalizeEstablishingReady,
  isTunnelUsable,
  killRecordedTunnel,
  reapStaleAndCrossOrgTunnels,
  readTunnelCacheEntry,
  retireTunnelRecord,
  waitForEstablishment,
} from "./cache.js";
import type { TunnelCacheOptions, TunnelOrgKey, TunnelReadyRecord } from "./cache.js";
import { buildCandidateList } from "./candidates.js";
import { isConnectivityFailure, isUnattributedQueryFailure } from "./classifier.js";
import {
  isRecordedTunnelProcess,
  killTunnelProcess,
  spawnTunnel,
  withScopedCfSession,
} from "./process.js";
import type { SpawnTunnelDeps, SpawnTunnelResult } from "./process.js";
import { probeTlsEndpoint, probeTunnelTls } from "./reachability.js";
import type { TlsProbe, TunnelTlsProbe } from "./reachability.js";
import {
  answeringTunnelTimeoutError,
  isShortenedConnectTimeout,
  isShortenedTimeoutOnReachableHost,
  shortenedTimeoutNotice,
  tunnelAnswers,
} from "./short-timeout.js";

/**
 * Everything `connectWithTunnelFallback` needs from `ConnectionConfig`,
 * declared locally rather than imported from `../connection.js` — that
 * module calls this one, and importing `ConnectionConfig` back from it
 * would create an import cycle. Kept structurally identical to (a subset
 * of) `ConnectionConfig` so callers pass their config object unchanged.
 */
export interface TunnelFallbackConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly schema: string;
  readonly certificate: string;
  readonly connectTimeoutMs: number;
  readonly appName: string;
  readonly orgName: string;
  readonly spaceName: string;
  readonly apiEndpoint: string;
  readonly selectorSource: SelectorSource;
  readonly tunnelMode: "auto" | "always";
  readonly refreshTunnel: boolean;
  readonly sapCredentials?: SapCredentials;
  readonly onTunnelStatus?: (message: string) => void;
}

export interface TunnelFallbackOverrides {
  readonly cache?: TunnelCacheOptions;
  readonly process?: SpawnTunnelDeps;
  /** TLS reachability check for a direct host; defaults to a real handshake (`probeTlsEndpoint`). */
  readonly reachability?: TlsProbe;
  /** The same check through a local forward; defaults to a real handshake (`probeTunnelTls`). */
  readonly tunnelReachability?: TunnelTlsProbe;
}

const EXPIRY_SAFETY_MARGIN_MS = 30_000;

function directParamsOf(config: TunnelFallbackConfig): DriverConnectParams {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    schema: config.schema,
    certificate: config.certificate,
    connectTimeoutMs: config.connectTimeoutMs,
  };
}

function tunneledParams(directParams: DriverConnectParams, localPort: number): DriverConnectParams {
  return { ...directParams, host: "127.0.0.1", port: localPort, servername: directParams.host };
}

function orgKeyOf(config: TunnelFallbackConfig): TunnelOrgKey {
  return { apiEndpoint: config.apiEndpoint, orgName: config.orgName };
}

function tunnelExpiryIso(): string {
  return new Date(
    Date.now() + DEFAULT_TUNNEL_KEEPALIVE_SECONDS * 1000 - EXPIRY_SAFETY_MARGIN_MS,
  ).toISOString();
}

async function discardQuietly(work: Promise<unknown>): Promise<void> {
  await work.catch(() => {
    // Best-effort cache/cleanup write; never let it block a connection.
  });
}

/**
 * Whether a failed connect-and-setup attempt means the tunnel itself isn't
 * trustworthy (should be discarded) rather than genuinely proven and just
 * hitting an unrelated, actionable error. Beyond the classified connectivity
 * failures, a `QueryError` carrying neither a `databaseCode` nor a `sqlState`
 * never got a real SQL-level response from HANA - it looks like a transport
 * failure (the connection died right after opening) disguised as a
 * `QueryError`, not a genuine rejection like "schema not found" (which
 * always carries one of these).
 */
function shouldDiscardTunnel(error: unknown): boolean {
  return isConnectivityFailure(error) || isUnattributedQueryFailure(error);
}

function tunnelProbeOf(overrides: TunnelFallbackOverrides): TunnelTlsProbe {
  return overrides.tunnelReachability ?? probeTunnelTls;
}

/**
 * Only the caller's shortened timeout ran out through a recorded tunnel,
 * which says nothing about the tunnel, so the tunnel itself is asked. One
 * that answers is kept, also for any other run using it right now, and the
 * caller learns what would help: this throws. One that does not (a hung or
 * half-dead forward) is retired, so the caller moves on to the direct
 * attempt in auto mode, or to a fresh tunnel.
 */
async function retireUnlessTunnelAnswers(
  error: unknown,
  record: TunnelReadyRecord,
  directParams: DriverConnectParams,
  overrides: TunnelFallbackOverrides,
): Promise<void> {
  if (await tunnelAnswers(record.localPort, directParams, tunnelProbeOf(overrides))) {
    throw answeringTunnelTimeoutError(error, { app: record.app, localPort: record.localPort, cached: true });
  }
  await discardQuietly(retireTunnelRecord(record, overrides.cache ?? {}));
}

/**
 * Connects through an already-known-ready tunnel record. A bare TCP-connect
 * success on an SSH local forward does not prove the remote leg is still
 * alive, so a failure here that looks untrustworthy (see
 * `shouldDiscardTunnel`) evicts the entry and reports "no usable cache"
 * rather than surfacing the error - the caller falls through to the direct
 * attempt or fresh discovery. Any other failure proves the tunnel itself
 * works, so it is left cached and the error is rethrown unchanged.
 */
async function tryReadyRecord(
  record: TunnelReadyRecord,
  driver: HanaDriver,
  config: TunnelFallbackConfig,
  directParams: DriverConnectParams,
  overrides: TunnelFallbackOverrides,
): Promise<DriverConnection | undefined> {
  try {
    const connection = await driver.connect(tunneledParams(directParams, record.localPort));
    config.onTunnelStatus?.(`connected via SSH tunnel through ${record.app}`);
    return connection;
  } catch (error) {
    if (isShortenedConnectTimeout(error, directParams.connectTimeoutMs)) {
      await retireUnlessTunnelAnswers(error, record, directParams, overrides);
      return undefined;
    }
    if (shouldDiscardTunnel(error)) {
      await discardQuietly(retireTunnelRecord(record, overrides.cache ?? {}));
      return undefined;
    }
    throw error;
  }
}

/** The target app, plus a cached "last worked" hint app if different - no `cf apps` I/O. */
function knownCandidates(targetAppName: string, hintApp: string | undefined): readonly string[] {
  return hintApp === undefined || hintApp === targetAppName
    ? [targetAppName]
    : [targetAppName, hintApp];
}

async function discoverAppsStdout(
  ctx: CfExecContext | undefined,
  timeoutMs: number,
): Promise<string | undefined> {
  try {
    return ctx === undefined ? await cf.cfAppsDirect(timeoutMs) : await cf.cfApps(ctx, timeoutMs);
  } catch {
    return;
  }
}

/**
 * Only called once the known candidates (target app, cached hint app) have
 * already been tried and failed - `cf apps` against a large space has been
 * measured at ~20s, nearly the entire shared budget on its own, so it must
 * never run before a cheaper, already-known candidate gets a chance, and it
 * must be bounded to whatever budget actually remains rather than retried
 * with the default (60s x 3-attempt) policy: a slow-but-eventually-
 * successful call inside an already-tight remaining budget would only get
 * slower if retried.
 */
async function discoverExtraCandidates(
  config: TunnelFallbackConfig,
  ctx: CfExecContext | undefined,
  alreadyTried: readonly string[],
  deadline: number,
): Promise<readonly string[]> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return [];
  }
  const stdout = await discoverAppsStdout(ctx, remainingMs);
  const base = buildCandidateList(config.appName, stdout, DEFAULT_TUNNEL_MAX_CANDIDATES);
  return base.filter((app) => !alreadyTried.includes(app));
}

async function isShortenedTimeoutThroughAnsweringTunnel(
  error: unknown,
  localPort: number,
  directParams: DriverConnectParams,
  overrides: TunnelFallbackOverrides,
): Promise<boolean> {
  return (
    isShortenedConnectTimeout(error, directParams.connectTimeoutMs) &&
    (await tunnelAnswers(localPort, directParams, tunnelProbeOf(overrides)))
  );
}

async function finalizeCandidateConnection(
  app: string,
  spawned: SpawnTunnelResult,
  driver: HanaDriver,
  config: TunnelFallbackConfig,
  directParams: DriverConnectParams,
  overrides: TunnelFallbackOverrides,
): Promise<DriverConnection | undefined> {
  const cacheOptions = overrides.cache ?? {};
  const readyRecord = {
    localPort: spawned.localPort,
    pid: spawned.pid,
    app,
    orgKey: orgKeyOf(config),
    expiresAt: tunnelExpiryIso(),
  };
  try {
    const connection = await driver.connect(tunneledParams(directParams, spawned.localPort));
    await discardQuietly(finalizeEstablishingReady(config.host, readyRecord, cacheOptions));
    config.onTunnelStatus?.(`connected via SSH tunnel through ${app}`);
    return connection;
  } catch (error) {
    if (await isShortenedTimeoutThroughAnsweringTunnel(error, spawned.localPort, directParams, overrides)) {
      // The forward works and only the caller's shortened timeout ran out:
      // keep it for the next run, and stop here, as every other candidate
      // would run out the same way after opening an SSH session of its own.
      await discardQuietly(finalizeEstablishingReady(config.host, readyRecord, cacheOptions));
      throw answeringTunnelTimeoutError(error, { app, localPort: spawned.localPort, cached: false });
    }
    if (shouldDiscardTunnel(error)) {
      await discardQuietly(finalizeEstablishingFailed(config.host, cacheOptions));
      // The connect attempt above can take the whole timeout, so the pid is
      // checked to still run this forward before it is signalled.
      const stopFresh =
        overrides.process?.killProcess ??
        ((pid: number | undefined): void => {
          if (pid !== undefined && isRecordedTunnelProcess(pid, spawned.localPort, config.host)) {
            killTunnelProcess(pid);
          }
        });
      stopFresh(spawned.pid);
      return undefined;
    }
    // The network path is proven even though this specific statement/setup
    // failed for an unrelated reason - keep the tunnel, surface the error.
    await discardQuietly(finalizeEstablishingReady(config.host, readyRecord, cacheOptions));
    throw error;
  } finally {
    // Recorded or stopped by now; an interrupt during the login above still
    // stopped this forward, which no record knew of yet.
    spawned.release();
  }
}

/** Everything one pass over the candidate apps shares. */
interface CandidateRun {
  readonly ctx: CfExecContext | undefined;
  readonly driver: HanaDriver;
  readonly config: TunnelFallbackConfig;
  readonly directParams: DriverConnectParams;
  /** Absolute `Date.now()`-comparable cutoff shared across every candidate. */
  readonly deadline: number;
  readonly overrides: TunnelFallbackOverrides;
  readonly attempts: CandidateAttempts;
}

async function tryRecordedTunnel(
  record: TunnelReadyRecord,
  run: CandidateRun,
): Promise<DriverConnection | undefined> {
  run.attempts.tried.push(record.app);
  return await tryReadyRecord(record, run.driver, run.config, run.directParams, run.overrides);
}

async function establishTunnelThrough(app: string, run: CandidateRun): Promise<DriverConnection | undefined> {
  const { config, overrides } = run;
  // Not caught here: a config error (e.g. an invalid keepalive value) is
  // static across every candidate, so it should abort the whole attempt
  // instead of being silently retried candidate-by-candidate.
  const spawned = await spawnTunnel(
    {
      cfHome: run.ctx?.cfHome,
      app,
      hanaHost: config.host,
      hanaPort: config.port,
      keepaliveSeconds: DEFAULT_TUNNEL_KEEPALIVE_SECONDS,
      deadline: run.deadline,
      candidateTimeoutMs: DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS,
    },
    {
      ...overrides.process,
      onFailureDiagnostic: (message) => {
        config.onTunnelStatus?.(`tunnel via ${app} failed: ${message}`);
      },
      onSpawn: () => {
        run.attempts.tried.push(app);
      },
    },
  );

  if (spawned === undefined) {
    await discardQuietly(finalizeEstablishingFailed(config.host, overrides.cache ?? {}));
    return undefined;
  }
  return await finalizeCandidateConnection(app, spawned, run.driver, config, run.directParams, overrides);
}

async function tryCandidate(app: string, run: CandidateRun): Promise<DriverConnection | undefined> {
  const { config } = run;
  const cacheOptions = run.overrides.cache ?? {};
  config.onTunnelStatus?.(`trying to reach ${config.host} via app ${app}...`);
  const claim = await claimEstablishing(config.host, process.pid, orgKeyOf(config), cacheOptions);

  if (claim.outcome === "already-ready") {
    return await tryRecordedTunnel(claim.record, run);
  }
  if (claim.outcome === "wait") {
    run.attempts.waitedOn.push(app);
    // Bounded to the same per-candidate ceiling a fresh establishment gets,
    // not the full remaining shared deadline: waitForEstablishment only
    // ever gives up once its own deadline is spent, so passing the full
    // deadline through would leave nothing for runCandidateLoop's own
    // iteration to try again once this wait doesn't pan out. Since the
    // tunnel cache is keyed by host (not by candidate app), "try again"
    // here means a further claimEstablishing call against the same
    // marker gets a chance to run - which only meaningfully differs from
    // this same wait if the marker's owner pid has died in the meantime
    // (claimEstablishing's staleness check reclaims a dead-owner marker
    // immediately, regardless of age); it is not an independent attempt
    // through a different app.
    const waitDeadline = Math.min(run.deadline, Date.now() + DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS);
    const ready = await waitForEstablishment(config.host, waitDeadline, undefined, cacheOptions);
    return ready === undefined ? undefined : await tryRecordedTunnel(ready, run);
  }
  return await establishTunnelThrough(app, run);
}

async function tryCachedTunnel(
  driver: HanaDriver,
  config: TunnelFallbackConfig,
  directParams: DriverConnectParams,
  overrides: TunnelFallbackOverrides,
): Promise<{ readonly connection: DriverConnection | undefined; readonly hintApp: string | undefined }> {
  const cacheOptions = overrides.cache ?? {};
  if (config.refreshTunnel) {
    // Not just "skip reuse": an un-evicted stale record would still be
    // sitting there as a "ready" entry, and claimEstablishing's own
    // already-ready detection (meant for a *different* invocation finishing
    // concurrently) would hand it right back out during discovery below.
    const superseded = await readTunnelCacheEntry(config.host, cacheOptions);
    await discardQuietly(evictTunnelCache(config.host, cacheOptions));
    if (superseded?.status === "ready") {
      // The tunnel this refresh supersedes would otherwise keep running,
      // consuming a live SSH session, until its own keepalive naturally
      // elapses (up to DEFAULT_TUNNEL_KEEPALIVE_SECONDS later).
      killRecordedTunnel(superseded, cacheOptions);
    }
    return { connection: undefined, hintApp: undefined };
  }
  const entry = await readTunnelCacheEntry(config.host, cacheOptions);
  if (entry?.status !== "ready") {
    return { connection: undefined, hintApp: undefined };
  }
  if (!(await isTunnelUsable(entry, cacheOptions))) {
    // An expired forward, or one whose port stopped answering, may still be
    // running; dropping only its record would leave it alive untracked.
    await discardQuietly(retireTunnelRecord(entry, cacheOptions));
    return { connection: undefined, hintApp: entry.app };
  }
  const connection = await tryReadyRecord(entry, driver, config, directParams, overrides);
  return { connection, hintApp: entry.app };
}

async function tryDirectConnect(
  driver: HanaDriver,
  config: TunnelFallbackConfig,
  directParams: DriverConnectParams,
  overrides: TunnelFallbackOverrides,
): Promise<{ readonly connection: DriverConnection | undefined; readonly directError: unknown }> {
  if (config.tunnelMode !== "auto") {
    return { connection: undefined, directError: undefined };
  }
  // A fallback is available for this attempt, so a silently-hanging (rather
  // than actively refused) direct connection should not be allowed to
  // consume the full connectTimeoutMs before the tunnel path even gets a
  // chance - that would risk an ~85s worst case (60s direct + 25s tunnel
  // budget) instead of a bounded ~40s. Capped at the same ceiling a single
  // tunnel candidate gets, so neither side of the fallback decision can
  // alone dominate it; never widens an already-shorter configured timeout.
  const boundedDirectParams: DriverConnectParams = {
    ...directParams,
    connectTimeoutMs: Math.min(directParams.connectTimeoutMs, DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS),
  };
  try {
    return { connection: await driver.connect(boundedDirectParams), directError: undefined };
  } catch (error) {
    if (!isConnectivityFailure(error)) {
      throw error;
    }
    const probe = overrides.reachability ?? probeTlsEndpoint;
    if (await isShortenedTimeoutOnReachableHost(error, directParams, probe)) {
      config.onTunnelStatus?.(shortenedTimeoutNotice(config.host, directParams.connectTimeoutMs));
      throw error;
    }
    return { connection: undefined, directError: error };
  }
}

async function tryCandidateList(
  apps: readonly string[],
  run: CandidateRun,
): Promise<DriverConnection | undefined> {
  for (const app of apps) {
    if (Date.now() >= run.deadline) {
      return undefined;
    }
    const connection = await tryCandidate(app, run);
    if (connection !== undefined) {
      return connection;
    }
  }
  return undefined;
}

async function runCandidateLoop(
  run: CandidateRun,
  hintApp: string | undefined,
): Promise<DriverConnection | undefined> {
  const known = knownCandidates(run.config.appName, hintApp);
  const knownConnection = await tryCandidateList(known, run);
  if (knownConnection !== undefined) {
    return knownConnection;
  }
  const discovered = await discoverExtraCandidates(run.config, run.ctx, known, run.deadline);
  return await tryCandidateList(discovered, run);
}

/**
 * The tunnel-fallback orchestration `Connection.open` calls instead of
 * `driver.connect()` directly: a cached tunnel first (in both modes), then
 * the direct attempt (auto mode only), then candidate apps under one shared
 * budget. On total failure, auto mode rethrows the direct attempt's error.
 */
export async function connectWithTunnelFallback(
  driver: HanaDriver,
  config: TunnelFallbackConfig,
  overrides: TunnelFallbackOverrides = {},
): Promise<DriverConnection> {
  const directParams = directParamsOf(config);
  const cacheOptions = overrides.cache ?? {};

  await discardQuietly(reapStaleAndCrossOrgTunnels(orgKeyOf(config), cacheOptions));

  const cached = await tryCachedTunnel(driver, config, directParams, overrides);
  if (cached.connection !== undefined) {
    return cached.connection;
  }

  const direct = await tryDirectConnect(driver, config, directParams, overrides);
  if (direct.connection !== undefined) {
    return direct.connection;
  }

  const deadline = Date.now() + DEFAULT_TUNNEL_FALLBACK_BUDGET_MS;
  const target = {
    apiEndpoint: config.apiEndpoint,
    orgName: config.orgName,
    spaceName: config.spaceName,
  };
  const attempts = createCandidateAttempts();
  const connection = await withScopedCfSession(
    config.selectorSource,
    target,
    config.sapCredentials,
    (ctx) =>
      runCandidateLoop({ ctx, driver, config, directParams, deadline, overrides, attempts }, cached.hintApp),
  );

  if (connection !== undefined) {
    return connection;
  }
  throw exhaustionError(config.host, direct.directError, attempts);
}
