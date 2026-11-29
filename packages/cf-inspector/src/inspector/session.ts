import { performance } from "node:perf_hooks";

import { CdpClient, createNodeWorkerClient } from "../cdp/client.js";
import { CfInspectorError } from "../types.js";
import type { InspectorConnectOptions, PauseEvent, ScriptInfo } from "../types.js";

import { asString, isRecord, toPauseEvent, toScriptInfo } from "./conversions.js";
import { connectAbortedError, discoverInspectorTargets } from "./discovery.js";
import type { InspectorTarget } from "./discovery.js";
import type {
  DebuggerState,
  InspectorSession,
  InspectorSessionGroup,
  InspectorWorkerTarget,
} from "./types.js";
import { isOwnStartPause, trackWaitingForDebugger } from "./waitingTarget.js";
import { EARLY_WORKER_END_MS, WorkerChurnGuard } from "./workerEnd.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_HOST = "127.0.0.1";
const PAUSE_BUFFER_LIMIT = 32;
const WORKER_DISCOVERY_SETTLE_MS = 500;

/**
 * How many bytes of scripts that are no longer referenced V8's debugger may
 * keep: none. Every run of a breakpoint condition compiles a new script, so
 * without a cap a logpoint on a hot line grows the target's memory for as long
 * as it is attached. The cap counts only source bytes, while each kept script
 * takes many times its source, so even the 10 MB DevTools uses let a short
 * condition hold about 120 MB per isolate; nothing here needs a script back
 * once V8 has collected it.
 */
const MAX_SCRIPTS_CACHE_BYTES = 0;

export class NodeWorkerDiscovery {
  private readonly workers = new Map<string, InspectorWorkerTarget>();
  private readonly detachListeners: readonly (() => void)[];
  public supported = false;
  private disposed = false;
  private readonly attachedListeners = new Set<(worker: InspectorWorkerTarget) => void>();
  private readonly detachedListeners = new Set<(sessionId: string) => void>();

  public constructor(private readonly client: CdpClient) {
    this.detachListeners = [
      client.on("NodeWorker.attachedToWorker", (raw) => {
        const worker = toInspectorWorkerTarget(raw);
        if (worker !== undefined) {
          this.workers.set(worker.sessionId, worker);
          for (const listener of this.attachedListeners) {
            listener(worker);
          }
        }
      }),
      client.on("NodeWorker.detachedFromWorker", (raw) => {
        const sessionId = readField(raw, "sessionId");
        if (typeof sessionId === "string") {
          this.workers.delete(sessionId);
          for (const listener of this.detachedListeners) {
            listener(sessionId);
          }
        }
      }),
    ];
  }

  public async enable(): Promise<void> {
    try {
      await this.client.send("NodeWorker.enable", { waitForDebuggerOnStart: false });
      this.supported = true;
    } catch (error: unknown) {
      if (!isUnsupportedNodeWorkerDomain(error)) {
        throw error;
      }
    }
  }

  public list(): readonly InspectorWorkerTarget[] {
    return [...this.workers.values()].sort(compareWorkers);
  }

  public onAttached(listener: (worker: InspectorWorkerTarget) => void): () => void {
    this.attachedListeners.add(listener);
    return (): void => {
      this.attachedListeners.delete(listener);
    };
  }

  public onDetached(listener: (sessionId: string) => void): () => void {
    this.detachedListeners.add(listener);
    return (): void => {
      this.detachedListeners.delete(listener);
    };
  }

  public async waitFor(
    predicate: (workers: readonly InspectorWorkerTarget[]) => InspectorWorkerTarget | undefined,
    timeoutMs = WORKER_DISCOVERY_SETTLE_MS,
  ): Promise<InspectorWorkerTarget | undefined> {
    const existing = predicate(this.list());
    if (existing !== undefined) {
      return existing;
    }
    return await new Promise<InspectorWorkerTarget | undefined>((resolve) => {
      let settled = false;
      const finish = (worker?: InspectorWorkerTarget): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        detach();
        resolve(worker);
      };
      const detach = this.onAttached(() => {
        const worker = predicate(this.list());
        if (worker !== undefined) {
          finish(worker);
        }
      });
      const timer = setTimeout(() => {
        finish();
      }, timeoutMs);
    });
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.supported && !this.client.isClosed) {
      try {
        await this.client.send("NodeWorker.disable");
      } catch {
        // best-effort: the parent inspector may already be closing
      }
    }
    for (const detach of this.detachListeners) {
      detach();
    }
    this.attachedListeners.clear();
    this.detachedListeners.clear();
  }
}

function isUnsupportedNodeWorkerDomain(error: unknown): boolean {
  if (!(error instanceof CfInspectorError) || error.code !== "CDP_REQUEST_FAILED") {
    return false;
  }
  return error.detail?.includes('"code":-32601') === true;
}

function compareWorkers(left: InspectorWorkerTarget, right: InspectorWorkerTarget): number {
  const leftId = Number.parseInt(left.workerId, 10);
  const rightId = Number.parseInt(right.workerId, 10);
  if (!Number.isNaN(leftId) && !Number.isNaN(rightId) && leftId !== rightId) {
    return leftId - rightId;
  }
  return left.workerId.localeCompare(right.workerId);
}

function toInspectorWorkerTarget(raw: unknown): InspectorWorkerTarget | undefined {
  const sessionId = readField(raw, "sessionId");
  const info = readField(raw, "workerInfo");
  if (typeof sessionId !== "string" || !isUnknownRecord(info)) {
    return undefined;
  }
  const workerId = asString(info["workerId"]);
  if (workerId.length === 0) {
    return undefined;
  }
  return {
    sessionId,
    workerId,
    type: asString(info["type"]),
    title: asString(info["title"]),
    url: asString(info["url"]),
  };
}

function readField(value: unknown, name: string): unknown {
  return isUnknownRecord(value) ? value[name] : void 0;
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function startNodeWorkerDiscovery(client: CdpClient): Promise<NodeWorkerDiscovery> {
  const discovery = new NodeWorkerDiscovery(client);
  await discovery.enable();
  return discovery;
}

function throwIfConnectAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw connectAbortedError();
  }
}

/**
 * Runs the slow part of a connection, mostly Debugger.enable streaming every
 * loaded script. An abort closes `client`, which fails its pending requests at
 * once; the step then reports ABORTED instead of the closed connection.
 */
async function abortableConnectStep<T>(
  client: CdpClient,
  signal: AbortSignal | undefined,
  step: () => Promise<T>,
): Promise<T> {
  if (signal === undefined) {
    return await step();
  }
  const onAbort = (): void => {
    client.dispose();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    throwIfConnectAborted(signal);
    return await step();
  } catch (error: unknown) {
    throw signal.aborted ? connectAbortedError() : error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

interface SelectedTarget {
  readonly target: InspectorTarget;
  readonly targetIndex: number;
  readonly targetCount: number;
}

/** Reads `/json/list` and picks the target at `options.targetIndex` (default 0). */
async function selectTarget(
  options: Pick<InspectorConnectOptions, "host" | "port" | "targetIndex" | "signal">,
  connectTimeoutMs: number,
): Promise<SelectedTarget> {
  const host = options.host ?? DEFAULT_HOST;
  throwIfConnectAborted(options.signal);
  const targets = await discoverInspectorTargets(host, options.port, connectTimeoutMs, options.signal);
  const targetIndex = options.targetIndex ?? 0;
  const target = targets[targetIndex];
  if (target === undefined) {
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `No inspector target at index ${targetIndex.toString()} on ${host}:${options.port.toString()} (available: ${targets.length.toString()})`,
    );
  }
  throwIfConnectAborted(options.signal);
  return { target, targetIndex, targetCount: targets.length };
}

/** Opens the WebSocket of a target; an abort during the handshake rejects with `ABORTED`. */
async function connectClient(url: string, connectTimeoutMs: number, signal: AbortSignal | undefined): Promise<CdpClient> {
  throwIfConnectAborted(signal);
  try {
    return await CdpClient.connect({ url, connectTimeoutMs, ...(signal === undefined ? {} : { signal }) });
  } catch (error: unknown) {
    throw signal?.aborted === true ? connectAbortedError() : error;
  }
}

export async function connectInspector(options: InspectorConnectOptions): Promise<InspectorSession> {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const { target, targetIndex, targetCount } = await selectTarget(options, connectTimeoutMs);
  const client = await connectClient(target.webSocketDebuggerUrl, connectTimeoutMs, options.signal);
  const workerDiscovery = new NodeWorkerDiscovery(client);
  const enableDomains = options.enableDomains !== false;
  const skipAllPauses = options.skipAllPauses === true;
  try {
    return await abortableConnectStep(client, options.signal, async () => {
      if (options.workerIndex === undefined && options.workerId === undefined) {
        // Independent CDP domains: sent together to save a round trip.
        const [, session] = await Promise.all([
          workerDiscovery.enable(),
          initSession(client, target, { kind: "main" }, { enableDomains, skipAllPauses }),
        ]);
        return withWorkerMetadata(session, workerDiscovery, targetIndex, targetCount);
      }
      const trackWorker = releaseWorkerOnTargetExit(client);
      await workerDiscovery.enable();
      return await initWorkerSession(
        client,
        workerDiscovery,
        { workerIndex: options.workerIndex, workerId: options.workerId },
        { targetIndex, targetCount },
        { enableDomains, skipAllPauses },
        trackWorker,
      );
    });
  } catch (err: unknown) {
    // The inspector handshake failed before the session reached the caller.
    // Close the WebSocket first: the discovery then skips NodeWorker.disable,
    // which an inspector that stopped answering would leave pending until
    // the request timeout.
    client.dispose();
    await workerDiscovery.dispose();
    throw err;
  }
}

interface WorkerSelector {
  readonly workerIndex: number | undefined;
  readonly workerId: string | undefined;
}

interface DomainSetup {
  readonly enableDomains: boolean;
  readonly skipAllPauses: boolean;
}

async function initWorkerSession(
  parent: CdpClient,
  discovery: NodeWorkerDiscovery,
  { workerIndex, workerId }: WorkerSelector,
  { targetIndex, targetCount }: Omit<SelectedTarget, "target">,
  setup: DomainSetup,
  onWorkerClient: (client: CdpClient) => void,
): Promise<InspectorSession> {
  if (!discovery.supported) {
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      "This runtime does not expose the NodeWorker CDP domain; --worker cannot be used. Run list-targets for available raw targets.",
    );
  }
  const worker = await discovery.waitFor((workers) => workerId === undefined
    ? (workerIndex === undefined ? undefined : workers[workerIndex])
    : workers.find((candidate) => candidate.workerId === workerId));
  if (worker === undefined) {
    // The target exited while the worker was looked for.
    const closed = parent.closedReason;
    if (closed !== undefined) {
      throw closed;
    }
    const workers = discovery.list();
    const selector = workerId === undefined
      ? `index ${(workerIndex ?? 0).toString()}`
      : `workerId ${JSON.stringify(workerId)}`;
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `No NodeWorker sub-session with ${selector} is currently attached (available: ${workers.length.toString()}). Ensure the worker is alive, then rerun list-targets.`,
    );
  }
  const client = await createNodeWorkerClient(parent, worker.sessionId);
  onWorkerClient(client);
  const session = await initSession(client, workerToInspectorTarget(worker), {
    kind: "worker",
    workerId: worker.workerId,
  }, setup);
  return withWorkerMetadata(session, discovery, targetIndex, targetCount, workerIndex, parent);
}

interface ExitRelay {
  readonly onTargetExit: () => void;
  readonly attach: (group: DynamicInspectorSessionGroup) => void;
}

/**
 * Passes the main isolate's exit to the group once it exists, which releases
 * its workers before it closes the connection. While the group is still being
 * set up there are no workers to release, and the connection simply closes.
 */
function createExitRelay(parent: CdpClient): ExitRelay {
  let release = (): void => {
    parent.dispose(targetExitError());
  };
  return {
    onTargetExit: (): void => {
      release();
    },
    attach: (group): void => {
      release = (): void => {
        void group.releaseForTargetExit();
      };
    },
  };
}

export async function connectInspectorGroup(
  options: Omit<InspectorConnectOptions, "workerIndex" | "workerId" | "enableDomains">,
): Promise<InspectorSessionGroup> {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const { target, targetIndex, targetCount } = await selectTarget(options, connectTimeoutMs);
  const parent = await connectClient(target.webSocketDebuggerUrl, connectTimeoutMs, options.signal);
  const discovery = new NodeWorkerDiscovery(parent);
  const skipAllPauses = options.skipAllPauses === true;
  const exitRelay = createExitRelay(parent);
  try {
    return await abortableConnectStep(parent, options.signal, async () => {
      // Independent CDP domains: sent together to save a round trip. Workers
      // reported meanwhile are kept by the discovery and attached below.
      const [, main] = await Promise.all([
        discovery.enable(),
        initSession(parent, target, { kind: "main" }, { skipAllPauses, onTargetExit: exitRelay.onTargetExit }),
      ]);
      const group = new DynamicInspectorSessionGroup(parent, discovery, main, {
        targetIndex,
        targetCount,
        skipAllPauses,
        ...(options.onWorkerChurn === undefined ? {} : { onWorkerChurn: options.onWorkerChurn }),
      });
      exitRelay.attach(group);
      await group.initialize();
      return group;
    });
  } catch (error: unknown) {
    // Closed first, as in connectInspector, so no request waits on it.
    parent.dispose();
    await discovery.dispose();
    throw error;
  }
}

class DynamicInspectorSessionGroup implements InspectorSessionGroup {
  private readonly sessions = new Map<string, InspectorSession>();
  private readonly listeners = new Set<(session: InspectorSession) => void>();
  private readonly removedListeners = new Set<(session: InspectorSession) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly pending = new Set<Promise<void>>();
  private readonly detachedSessionIds = new Set<string>();
  /** Workers whose session is still being set up. */
  private readonly attachingSessionIds = new Set<string>();
  /**
   * When the setup of each worker began that Node reported as it started; the
   * workers already running when the group connected end at any moment.
   */
  private readonly attachStartedAt = new Map<string, number>();
  private endedWhileAttachingCount = 0;
  /** Clients of workers whose session is still being set up. */
  private readonly attachingClients = new Set<CdpClient>();
  private readonly detachDiscoveryListeners: readonly (() => void)[];
  private readonly churn: WorkerChurnGuard;
  /**
   * Whether the workers of this process wait for a debugger as they start, as
   * every worker of a process started with --inspect-brk or --inspect-wait
   * does. Node does not say so when it reports a worker, so it is learned from
   * the main isolate waiting at connect, or from a worker being set up.
   */
  private workersWaitForDebugger: boolean;
  private initializationError: Error | undefined;
  private initializing = true;
  private disposed = false;

  public readonly workerDiscoverySupported: boolean;
  public readonly targetIndex: number;
  public readonly targetCount: number;
  private readonly skipAllPauses: boolean;

  public constructor(
    private readonly parent: CdpClient,
    private readonly discovery: NodeWorkerDiscovery,
    main: InspectorSession,
    placement: {
      readonly targetIndex: number;
      readonly targetCount: number;
      readonly skipAllPauses: boolean;
      readonly onWorkerChurn?: (endedWorkers: number, windowMs: number) => void;
    },
  ) {
    this.targetIndex = placement.targetIndex;
    this.targetCount = placement.targetCount;
    this.skipAllPauses = placement.skipAllPauses;
    this.churn = new WorkerChurnGuard(placement.onWorkerChurn);
    this.workersWaitForDebugger = main.debuggerState.waitingForDebugger === true;
    this.workerDiscoverySupported = discovery.supported;
    this.sessions.set("main", main);
    this.detachDiscoveryListeners = [
      discovery.onAttached((worker) => {
        this.queueWorker(worker, true);
      }),
      discovery.onDetached((sessionId) => {
        void this.detachWorker(sessionId);
      }),
    ];
  }

  public get workersLeftAlone(): boolean {
    return this.churn.tripped;
  }

  public get workersEndedWhileAttaching(): number {
    return this.endedWhileAttachingCount;
  }

  public async initialize(): Promise<void> {
    for (const worker of this.discovery.list()) {
      this.queueWorker(worker, false);
    }
    await this.waitForPending();
    this.initializing = false;
    if (this.initializationError !== undefined) {
      throw this.initializationError;
    }
  }

  public list(): readonly InspectorSession[] {
    return [...this.sessions.values()];
  }

  public onSession(listener: (session: InspectorSession) => void): () => void {
    this.listeners.add(listener);
    for (const session of this.sessions.values()) {
      listener(session);
    }
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  public onSessionRemoved(listener: (session: InspectorSession) => void): () => void {
    this.removedListeners.add(listener);
    return (): void => {
      this.removedListeners.delete(listener);
    };
  }

  public onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return (): void => {
      this.errorListeners.delete(listener);
    };
  }

  /**
   * Called once the main isolate's default context is destroyed, that is,
   * when the process is exiting. Node waits for attached clients before it
   * lets the process end, and a worker left paused never ends, so every
   * worker is released before the connection is closed.
   */
  public async releaseForTargetExit(): Promise<void> {
    const main = this.sessions.get("main");
    const workers = this.list().filter((session) => session !== main).map((session) => session.client);
    // A worker still being attached has no session yet, but it may be paused.
    await Promise.allSettled([...workers, ...this.attachingClients].map(releaseWorker));
    this.parent.dispose(targetExitError());
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const detach of this.detachDiscoveryListeners) {
      detach();
    }
    await Promise.allSettled([...this.pending]);
    // Worker sessions are independent of each other, so one round trip closes
    // them all. The main session goes last because closing it closes the
    // parent connection the worker sessions are carried by.
    const main = this.sessions.get("main");
    const workers = this.list().filter((session) => session !== main);
    await Promise.allSettled(workers.map(async (session) => {
      await session.dispose();
    }));
    if (main !== undefined) {
      try {
        await main.dispose();
      } catch {
        // Continue closing the discovery and the parent transport.
      }
    }
    this.sessions.clear();
    this.listeners.clear();
    this.removedListeners.clear();
    this.errorListeners.clear();
    await this.discovery.dispose();
    this.parent.dispose();
  }

  /** `started` tells a worker that Node reported as it started from one running already. */
  private queueWorker(worker: InspectorWorkerTarget, started: boolean): void {
    if (this.disposed || this.sessions.has(worker.sessionId)) {
      return;
    }
    if (this.churn.tripped) {
      this.releaseUnattachedWorker(worker);
      return;
    }
    this.attachingSessionIds.add(worker.sessionId);
    if (started) {
      this.attachStartedAt.set(worker.sessionId, performance.now());
    }
    const pending = this.attachWorker(worker).catch((error: unknown) => {
      const normalized = error instanceof Error ? error : new Error("Worker inspector attachment failed");
      if (this.initializing && this.initializationError === undefined) {
        this.initializationError = normalized;
      }
      for (const listener of this.errorListeners) {
        listener(normalized);
      }
    }).finally(() => {
      this.pending.delete(pending);
      this.attachingSessionIds.delete(worker.sessionId);
      this.detachedSessionIds.delete(worker.sessionId);
    });
    this.pending.add(pending);
  }

  /**
   * A worker the group no longer sets up, after the churn guard tripped, is
   * still let run in a process whose workers wait for a debugger: nothing else
   * would release it. That one message is all it gets.
   */
  private releaseUnattachedWorker(worker: InspectorWorkerTarget): void {
    if (!this.workersWaitForDebugger) {
      return;
    }
    this.parent.send("NodeWorker.sendMessageToWorker", {
      sessionId: worker.sessionId,
      message: JSON.stringify({ id: 1, method: "Runtime.runIfWaitingForDebugger" }),
    }).catch(() => {
      // The worker may have ended already.
    });
  }

  private async attachWorker(worker: InspectorWorkerTarget): Promise<void> {
    const client = await createNodeWorkerClient(this.parent, worker.sessionId);
    this.attachingClients.add(client);
    // Seen while the worker is set up, also when it ends before that is done.
    const stopWatchingWait = client.on("NodeRuntime.waitingForDebugger", () => {
      this.workersWaitForDebugger = true;
    });
    try {
      const session = await initSession(client, workerToInspectorTarget(worker), {
        kind: "worker",
        workerId: worker.workerId,
      }, { skipAllPauses: this.skipAllPauses }).finally(() => {
        this.attachingClients.delete(client);
      });
      if (this.disposed || this.detachedSessionIds.delete(worker.sessionId)) {
        await session.dispose();
        return;
      }
      this.sessions.set(worker.sessionId, session);
      for (const listener of this.listeners) {
        listener(session);
      }
    } catch (error: unknown) {
      client.dispose();
      // A worker that ended while it was being attached, as a pool recycles
      // its workers, is simply gone: Node reports it detached before its
      // pending messages fail.
      if (!this.disposed && !this.detachedSessionIds.delete(worker.sessionId)) {
        throw error;
      }
    } finally {
      stopWatchingWait();
    }
  }

  private async detachWorker(sessionId: string): Promise<void> {
    const attaching = this.attachingSessionIds.has(sessionId);
    const startedAt = this.attachStartedAt.get(sessionId);
    this.attachStartedAt.delete(sessionId);
    if (startedAt !== undefined && (attaching || performance.now() - startedAt < EARLY_WORKER_END_MS)) {
      this.churn.noteEnd();
    }
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      // A worker still being set up is dropped once that ends. Any other was
      // never set up, such as one started after the churn guard tripped.
      if (attaching) {
        this.endedWhileAttachingCount += 1;
        this.detachedSessionIds.add(sessionId);
      }
      return;
    }
    this.sessions.delete(sessionId);
    for (const listener of this.removedListeners) {
      listener(session);
    }
    await session.dispose();
  }

  private async waitForPending(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }
}

function withWorkerMetadata(
  session: InspectorSession,
  discovery: NodeWorkerDiscovery,
  targetIndex: number,
  targetCount: number,
  workerIndex?: number,
  parent?: CdpClient,
): InspectorSession {
  return {
    ...session,
    targetIndex,
    targetCount,
    ...(workerIndex === undefined ? {} : { workerIndex }),
    workerTargets: discovery.list(),
    workerDiscoverySupported: discovery.supported,
    dispose: async (): Promise<void> => {
      await session.dispose();
      await discovery.dispose();
      parent?.dispose();
    },
  };
}

function workerToInspectorTarget(worker: InspectorWorkerTarget): InspectorTarget {
  return {
    description: "Node worker sub-session",
    id: worker.workerId,
    title: worker.title,
    type: worker.type,
    url: worker.url,
    webSocketDebuggerUrl: `node-worker://${worker.sessionId}`,
  };
}

export interface NodeWorkerTargetsResult {
  readonly supported: boolean;
  readonly workers: readonly InspectorWorkerTarget[];
}

/**
 * Lists the workers of one raw target. Aborting `signal` closes the connection
 * and rejects with `ABORTED`, which matters for an inspector that accepts the
 * connection and never answers.
 */
export async function discoverNodeWorkerTargets(
  target: InspectorTarget,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<NodeWorkerTargetsResult> {
  const client = await connectClient(target.webSocketDebuggerUrl, connectTimeoutMs, signal);
  let discovery: NodeWorkerDiscovery | undefined;
  try {
    return await abortableConnectStep(client, signal, async () => {
      discovery = await startNodeWorkerDiscovery(client);
      return { supported: discovery.supported, workers: discovery.list() };
    });
  } finally {
    await discovery?.dispose();
    client.dispose();
  }
}

interface SessionSetup {
  /** Enable the Runtime and Debugger domains (default: true). */
  readonly enableDomains?: boolean;
  /** Skip every pause, set before the Debugger domain is enabled (default: false). */
  readonly skipAllPauses?: boolean;
  /**
   * Called on a main isolate when its default context is destroyed, which is
   * the process exiting (default: close the connection). Node waits for
   * attached clients before it lets the process end. A worker's own exit is
   * handled by NodeWorker.detachedFromWorker instead.
   */
  readonly onTargetExit?: () => void;
}

async function initSession(
  client: CdpClient,
  target: InspectorSession["target"],
  isolate: NonNullable<InspectorSession["isolate"]>,
  setup: SessionSetup = {},
): Promise<InspectorSession> {
  const enableDomains = setup.enableDomains !== false;
  const skipAllPauses = setup.skipAllPauses === true;
  const scripts = new Map<string, ScriptInfo>();
  const pauseBuffer: PauseEvent[] = [];
  const pauseWaitGate = { active: false };
  const debuggerState: DebuggerState = { paused: false };
  if (isolate.kind === "main") {
    const onTargetExit = setup.onTargetExit ?? ((): void => {
      client.dispose(targetExitError());
    });
    // Without the Runtime domain, the default context's end is not reported.
    if (enableDomains) {
      registerExitTracking(client, onTargetExit);
    } else {
      notifyOnTargetExit(client, onTargetExit);
    }
  } else if (enableDomains) {
    registerExitTracking(client, () => {
      debuggerState.isolateEnded = true;
    });
  }
  if (enableDomains) {
    registerScriptTracking(client, scripts);
    registerPauseTracking(client, scripts, pauseBuffer, pauseWaitGate, debuggerState);
    // Independent domains: sent together to save a round trip. Debugger.enable
    // answers after one scriptParsed per loaded script; a large app sends many
    // megabytes, so the request times out only once that stream stalls.
    // Skipping pauses is set first: V8 keeps it when the domain is enabled, so
    // no `debugger` statement can stop the target in between.
    await Promise.all([
      client.send("Runtime.enable"),
      // Any isolate of a process started with --inspect-brk or --inspect-wait waits.
      trackWaitingForDebugger(client, debuggerState),
      ...(skipAllPauses ? [client.send("Debugger.setSkipAllPauses", { skip: true })] : []),
      client.send(
        "Debugger.enable",
        { maxScriptsCacheSize: MAX_SCRIPTS_CACHE_BYTES },
        { progressEvents: ["Debugger.scriptParsed"] },
      ),
    ]);
  } else {
    // An evaluation in a waiting isolate must not await a promise; see evaluateGlobal.
    await trackWaitingForDebugger(client, debuggerState);
  }
  return createSession(
    client,
    target,
    isolate,
    { scripts, pauseBuffer, pauseWaitGate, debuggerState },
    enableDomains,
  );
}

function targetExitError(): CfInspectorError {
  return new CfInspectorError(
    "INSPECTOR_CONNECTION_FAILED",
    "The target process is exiting; the inspector connection was closed to let it exit",
  );
}

/**
 * Calls `onExit` once the isolate's default context is destroyed. For the
 * main isolate that is the process exiting: Node then waits for every attached
 * client to disconnect before it lets the process end, so staying connected
 * would hold a stopping app, such as one being restarted, until the command
 * itself ended. For a worker it is the worker ending.
 */
function registerExitTracking(client: CdpClient, onExit: () => void): void {
  const defaultContexts = new Set<number>();
  client.on("Runtime.executionContextCreated", (raw) => {
    const context = isRecord(raw) ? raw["context"] : undefined;
    if (!isRecord(context) || typeof context["id"] !== "number") {
      return;
    }
    const auxData = context["auxData"];
    if (isRecord(auxData) && auxData["isDefault"] === true) {
      defaultContexts.add(context["id"]);
    }
  });
  client.on("Runtime.executionContextDestroyed", (raw) => {
    const contextId = isRecord(raw) ? raw["executionContextId"] : undefined;
    if (typeof contextId === "number" && defaultContexts.has(contextId)) {
      defaultContexts.delete(contextId);
      onExit();
    }
  });
}

/** Resolves when `work` settles or after `ms`, whichever comes first. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([work]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Calls `onExit` once the process ends, for a connection that does not track
 * the main isolate's default context: asked to, Node reports
 * `NodeRuntime.waitingForDisconnect` and waits for this client. It reports it
 * only to clients that asked before the process ended, so the request is sent
 * ahead of anything slower, without waiting for its answer: Node handles it
 * before the requests that follow. A runtime without that notification keeps
 * the process until the command ends, as before.
 */
function notifyOnTargetExit(client: CdpClient, onExit: () => void): void {
  client.on("NodeRuntime.waitingForDisconnect", onExit);
  client.send("NodeRuntime.notifyWhenWaitingForDisconnect", { enabled: true }).catch(() => {
    // Not supported here, or the connection closed: the command ends on its own terms.
  });
}

/**
 * With one worker pinned, nothing tracks the main isolate on `parent`, so the
 * process's exit is learned from Node itself, asked before the worker is
 * attached so that an exit during the attach is not missed. The worker, from
 * the moment its client exists, is released, then the connection closed, as a
 * group does. Returns the function that hands over the worker's client.
 */
function releaseWorkerOnTargetExit(parent: CdpClient): (worker: CdpClient) => void {
  let worker: CdpClient | undefined;
  notifyOnTargetExit(parent, () => {
    void (worker === undefined ? Promise.resolve() : releaseWorker(worker)).then(() => {
      parent.dispose(targetExitError());
    });
  });
  return (client): void => {
    worker = client;
  };
}

/**
 * Lets a worker run on while its process exits: it skips every further pause
 * and resumes if it is paused. A worker left paused keeps the process alive
 * for good, because Node waits for it.
 */
async function releaseWorker(client: CdpClient): Promise<void> {
  await settleWithin(Promise.allSettled([
    client.send("Debugger.setSkipAllPauses", { skip: true }),
    client.send("Debugger.resume"),
  ]), 1_000);
}

/**
 * Scripts without a URL, mostly one per run of a breakpoint condition, are
 * left out: no breakpoint or listing can refer to them, and a logpoint on a
 * hot line would add one per hit for as long as the command runs.
 */
function registerScriptTracking(client: CdpClient, scripts: Map<string, ScriptInfo>): void {
  client.on("Debugger.scriptParsed", (raw) => {
    const script = toScriptInfo(raw);
    if (script !== undefined && script.url.length > 0) {
      scripts.set(script.scriptId, script);
    }
  });
}

function registerPauseTracking(
  client: CdpClient,
  scripts: ReadonlyMap<string, ScriptInfo>,
  pauseBuffer: PauseEvent[],
  pauseWaitGate: { active: boolean },
  debuggerState: DebuggerState,
): void {
  client.on("Debugger.paused", (raw) => {
    const event = toPauseEvent(raw, performance.now(), scripts);
    if (isOwnStartPause(event.reason, debuggerState)) {
      client.send("Debugger.resume").catch(() => {
        // The connection closed; nothing is left paused by this session.
      });
      return;
    }
    debuggerState.paused = true;
    debuggerState.currentPause = event;
    if (pauseWaitGate.active) {
      return;
    }
    if (pauseBuffer.length >= PAUSE_BUFFER_LIMIT) {
      pauseBuffer.shift();
    }
    pauseBuffer.push(event);
  });
  client.on("Debugger.resumed", () => {
    debuggerState.paused = false;
    delete debuggerState.currentPause;
    debuggerState.lastResumedAtMs = performance.now();
    // A buffered pause has ended, such as one that lost a fan-out race and was
    // resumed by it; its call frames are gone, so no wait may return it.
    pauseBuffer.length = 0;
  });
}

interface SessionState {
  readonly scripts: ReadonlyMap<string, ScriptInfo>;
  readonly pauseBuffer: PauseEvent[];
  readonly pauseWaitGate: { active: boolean };
  readonly debuggerState: DebuggerState;
}

function createSession(
  client: CdpClient,
  target: InspectorSession["target"],
  isolate: NonNullable<InspectorSession["isolate"]>,
  state: SessionState,
  debuggerEnabled: boolean,
): InspectorSession {
  return {
    client,
    target,
    isolate,
    ...state,
    dispose: async (): Promise<void> => {
      if (debuggerEnabled) {
        try {
          await client.send("Debugger.disable");
        } catch {
          // best-effort
        }
      }
      client.dispose();
    },
  };
}

export const internalsForTesting = {
  initSession,
  startNodeWorkerDiscovery,
};
