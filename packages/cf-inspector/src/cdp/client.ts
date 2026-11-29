import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";

import { CfInspectorError } from "../types.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export interface CdpTransportEventMap {
  readonly message: (data: string) => void;
  readonly close: () => void;
  readonly error: (err: Error) => void;
}

export interface CdpTransport {
  send(payload: string): void;
  close(): void;
  readonly readyState: number;
  on<E extends keyof CdpTransportEventMap>(event: E, listener: CdpTransportEventMap[E]): void;
  off<E extends keyof CdpTransportEventMap>(event: E, listener: CdpTransportEventMap[E]): void;
}

export interface CdpTransportFactoryOptions {
  readonly connectTimeoutMs?: number;
  /** Aborting drops a connection that is still being opened; the factory rejects with `ABORTED`. */
  readonly signal?: AbortSignal;
}

export type CdpTransportFactory = (
  url: string,
  options?: CdpTransportFactoryOptions,
) => Promise<CdpTransport>;

export interface CdpClientOptions {
  readonly url: string;
  readonly transportFactory?: CdpTransportFactory;
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  /** Passed to the transport factory: aborting stops the connection while it is opened. */
  readonly signal?: AbortSignal;
}

export interface CdpWaitOptions<T> {
  readonly timeoutMs: number;
  readonly predicate?: (params: T) => boolean;
  readonly signal?: AbortSignal;
}

export interface CdpSendOptions {
  /**
   * Events that show the request is still being answered. Each one restarts
   * the request timeout, so the request fails only after that long without
   * progress. `Debugger.enable` answers once it has sent a
   * `Debugger.scriptParsed` for every loaded script, which can take minutes
   * over a slow tunnel.
   */
  readonly progressEvents?: readonly string[];
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  readonly stopProgress: () => void;
}

interface ResponseWaiter {
  /** Answers to requests with a lower id were sent before the wait started. */
  readonly firstRequestId: number;
  readonly resolve: (receivedAtMs: number | undefined) => void;
}

interface ParsedMessage {
  readonly id?: number;
  readonly method?: string;
  readonly result?: unknown;
  readonly params?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

interface NodeWorkerEventParams {
  readonly sessionId?: unknown;
  readonly message?: unknown;
}

function parseMessage(raw: string): ParsedMessage | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

async function loadDefaultFactory(): Promise<CdpTransportFactory> {
  const mod = await import("./wsTransport.js");
  return mod.wsTransportFactory;
}

export class CdpClient {
  private readonly transport: CdpTransport;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly responseWaiters = new Set<ResponseWaiter>();
  private readonly emitter = new EventEmitter();
  private nextId = 1;
  private closed = false;
  private closeReason: Error | undefined;

  private readonly handleMessage = (raw: string): void => {
    const parsed = parseMessage(raw);
    if (!parsed) {
      return;
    }
    if (typeof parsed.id === "number") {
      this.handleResponse(parsed);
      return;
    }
    if (typeof parsed.method === "string") {
      // A throwing listener must not crash the WS message pipeline. Without
      // this guard, EventEmitter rethrows on the first uncaught listener
      // exception and the rest of the dispatch stops — including downstream
      // listeners that need to settle pending requests.
      this.safeEmit(parsed.method, parsed.params);
      this.safeEmit("event", { method: parsed.method, params: parsed.params });
    }
  };

  private safeEmit(event: string, payload: unknown): void {
    // EventEmitter.emit re-throws on the first listener's exception and skips
    // the rest. Iterate explicitly so one bad listener does not deny later
    // listeners (e.g. the pause buffer pusher) from observing the event.
    const listeners = this.emitter.listeners(event);
    for (const listener of listeners) {
      try {
        (listener as (payload: unknown) => void)(payload);
      } catch {
        // Listener exceptions are caller bugs; swallow to keep the pipeline alive.
      }
    }
  }

  private readonly handleClose = (): void => {
    this.markClosed(new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Inspector connection closed"));
  };

  private readonly handleError = (err: Error): void => {
    this.markClosed(
      err instanceof CfInspectorError
        ? err
        : new CfInspectorError("INSPECTOR_CONNECTION_FAILED", err.message),
    );
  };

  private constructor(transport: CdpTransport, requestTimeoutMs: number) {
    this.transport = transport;
    this.requestTimeoutMs = requestTimeoutMs;
    // Every worker session listens on its parent's client and stops when it
    // ends, so more than ten of them on one pool is not a leak.
    this.emitter.setMaxListeners(0);
    transport.on("message", this.handleMessage);
    transport.on("close", this.handleClose);
    transport.on("error", this.handleError);
    // A worker transport can close while its client is still being created.
    if (transport.readyState !== 1) {
      this.markClosed(new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Inspector connection closed"));
    }
  }

  public static async connect(options: CdpClientOptions): Promise<CdpClient> {
    const factory = options.transportFactory ?? (await loadDefaultFactory());
    const factoryOptions: CdpTransportFactoryOptions = {
      ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    const transport = await factory(options.url, factoryOptions);
    return new CdpClient(transport, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  }

  public async send<TResult = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: CdpSendOptions = {},
  ): Promise<TResult> {
    if (this.closed) {
      throw this.closeReason ?? new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Connection closed");
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    const progressEvents = options.progressEvents ?? [];
    return await new Promise<TResult>((resolve, reject) => {
      const restartTimer = (): void => {
        const entry = this.pending.get(id);
        if (entry === undefined) {
          return;
        }
        clearTimeout(entry.timer);
        entry.timer = this.createRequestTimer(id, method, reject, true);
      };
      const detachers = progressEvents.map((event) => this.on(event, restartTimer));
      this.pending.set(id, {
        resolve: (value): void => {
          resolve(value as TResult);
        },
        reject,
        timer: this.createRequestTimer(id, method, reject, false),
        stopProgress: (): void => {
          for (const detach of detachers) {
            detach();
          }
        },
      });
      this.sendPayload(id, method, payload, reject);
    });
  }

  public on(method: string, listener: (params: unknown) => void): () => void {
    this.emitter.on(method, listener);
    return (): void => {
      this.emitter.off(method, listener);
    };
  }

  public async waitFor<T = unknown>(
    method: string,
    options: CdpWaitOptions<T> = {
      timeoutMs: this.requestTimeoutMs,
    },
  ): Promise<T> {
    if (this.closed) {
      throw this.closeReason ?? new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Connection closed");
    }
    if (options.signal?.aborted === true) {
      throw this.createWaitAbortError(method);
    }
    return await this.createEventWait(method, options);
  }

  private createEventWait<T>(method: string, options: CdpWaitOptions<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let offEvent = (): void => undefined;
      let offClose = (): void => undefined;
      const cleanup = (): void => {
        clearTimeout(timer);
        offEvent();
        offClose();
        options.signal?.removeEventListener("abort", onAbort);
      };
      const resolveOnce = (value: T): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };
      const rejectOnce = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = (): void => {
        rejectOnce(this.createWaitAbortError(method));
      };
      const timer = setTimeout(() => {
        rejectOnce(this.createWaitTimeoutError(method, options.timeoutMs));
      }, options.timeoutMs);
      offEvent = this.on(method, (raw) => {
        const params = raw as T;
        if (!this.eventMatches(params, options.predicate)) {
          return;
        }
        resolveOnce(params);
      });
      offClose = this.onClose((error) => {
        rejectOnce(error);
      });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted === true) {
        onAbort();
      }
    });
  }

  private eventMatches<T>(params: T, predicate: ((params: T) => boolean) | undefined): boolean {
    if (predicate === undefined) {
      return true;
    }
    try {
      return predicate(params);
    } catch {
      return false;
    }
  }

  /**
   * Resolves with the time (`performance.now()`) at which the first answer to
   * a request sent after this call arrives, or `undefined` once the
   * connection closes. Answers to earlier requests do not count; on a parent
   * connection they include worker traffic. Requests written back to back are
   * answered in order, so that first answer marks when the inspectee handled
   * the batch, even if the inspector socket holds later answers back.
   */
  public async nextResponseAt(): Promise<number | undefined> {
    if (this.closed) {
      return undefined;
    }
    const firstRequestId = this.nextId;
    return await new Promise<number | undefined>((resolve) => {
      this.responseWaiters.add({ firstRequestId, resolve });
    });
  }

  private settleResponseWaiters(receivedAtMs?: number, responseId?: number): void {
    for (const waiter of [...this.responseWaiters]) {
      if (responseId !== undefined && responseId < waiter.firstRequestId) {
        continue;
      }
      this.responseWaiters.delete(waiter);
      waiter.resolve(receivedAtMs);
    }
  }

  public onClose(listener: (err: Error) => void): () => void {
    if (this.closed) {
      const reason = this.closeReason ?? new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Connection closed");
      queueMicrotask(() => {
        listener(reason);
      });
      return (): void => {
        // already closed; nothing to detach
      };
    }
    this.emitter.on("__close__", listener);
    return (): void => {
      this.emitter.off("__close__", listener);
    };
  }

  /** Closes the connection; pending requests and waits fail with `reason`. */
  public dispose(reason?: CfInspectorError): void {
    if (this.closed) {
      return;
    }
    this.transport.off("message", this.handleMessage);
    this.transport.off("close", this.handleClose);
    this.transport.off("error", this.handleError);
    try {
      this.transport.close();
    } catch {
      // best-effort
    }
    this.markClosed(reason ?? new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Connection disposed"));
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  /** The error that requests fail with once the connection has closed. */
  public get closedReason(): Error | undefined {
    if (!this.closed) {
      return undefined;
    }
    return this.closeReason ?? new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Connection closed");
  }

  /** Removes a request from the pending set, with its timer and progress listeners. */
  private takePending(id: number): PendingRequest | undefined {
    const pending = this.pending.get(id);
    if (pending === undefined) {
      return undefined;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.stopProgress();
    return pending;
  }

  private handleResponse(parsed: ParsedMessage): void {
    const pending = this.takePending(parsed.id ?? -1);
    if (!pending) {
      return;
    }
    this.settleResponseWaiters(performance.now(), parsed.id);
    if (parsed.error) {
      pending.reject(
        new CfInspectorError(
          "CDP_REQUEST_FAILED",
          `CDP request ${(parsed.id ?? -1).toString()} failed: ${parsed.error.message}`,
          JSON.stringify(parsed.error),
        ),
      );
      return;
    }
    pending.resolve(parsed.result);
  }

  private createRequestTimer(
    id: number,
    method: string,
    reject: (error: Error) => void,
    progressSeen: boolean,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.takePending(id);
      const waited = `${this.requestTimeoutMs.toString()}ms`;
      reject(
        new CfInspectorError(
          "CDP_REQUEST_FAILED",
          progressSeen
            ? `CDP method ${method} made no progress for ${waited}`
            : `CDP method ${method} timed out after ${waited}`,
        ),
      );
    }, this.requestTimeoutMs);
  }

  private createWaitTimeoutError(method: string, timeoutMs: number): CfInspectorError {
    return new CfInspectorError(
      "BREAKPOINT_NOT_HIT",
      `Timed out waiting for ${method} after ${timeoutMs.toString()}ms`,
    );
  }

  private createWaitAbortError(method: string): CfInspectorError {
    return new CfInspectorError("ABORTED", `Aborted while waiting for ${method}`);
  }

  private sendPayload(
    id: number,
    method: string,
    payload: string,
    reject: (error: Error) => void,
  ): void {
    try {
      this.transport.send(payload);
    } catch (err: unknown) {
      this.takePending(id);
      const message = err instanceof Error ? err.message : String(err);
      reject(new CfInspectorError("CDP_REQUEST_FAILED", `Failed to send ${method}: ${message}`));
    }
  }

  private markClosed(reason: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeReason = reason;
    for (const id of [...this.pending.keys()]) {
      this.takePending(id)?.reject(reason);
    }
    this.settleResponseWaiters();
    this.emitter.emit("__close__", reason);
    this.emitter.removeAllListeners();
  }
}

class NodeWorkerTransport implements CdpTransport {
  private readonly emitter = new EventEmitter();
  private readonly detachParentListeners: readonly (() => void)[];
  public readyState = 1;

  public constructor(
    private readonly parent: CdpClient,
    private readonly sessionId: string,
  ) {
    this.detachParentListeners = [
      parent.on("NodeWorker.receivedMessageFromWorker", (raw) => {
        this.forwardWorkerMessage(raw);
      }),
      parent.on("NodeWorker.detachedFromWorker", (raw) => {
        this.handleWorkerDetach(raw);
      }),
      parent.onClose((error) => {
        this.closeWithError(error);
      }),
    ];
  }

  public send(payload: string): void {
    if (this.readyState !== 1) {
      throw new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Worker inspector session is closed");
    }
    void this.parent.send("NodeWorker.sendMessageToWorker", {
      sessionId: this.sessionId,
      message: payload,
    }).catch((error: unknown) => {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.closeWithError(normalized);
    });
  }

  public close(): void {
    this.finishClose();
  }

  public on<E extends keyof CdpTransportEventMap>(
    event: E,
    listener: CdpTransportEventMap[E],
  ): void {
    this.emitter.on(event, listener);
  }

  public off<E extends keyof CdpTransportEventMap>(
    event: E,
    listener: CdpTransportEventMap[E],
  ): void {
    this.emitter.off(event, listener);
  }

  private forwardWorkerMessage(raw: unknown): void {
    const params = asNodeWorkerEventParams(raw);
    if (params.sessionId !== this.sessionId || typeof params.message !== "string") {
      return;
    }
    this.emitter.emit("message", params.message);
  }

  private handleWorkerDetach(raw: unknown): void {
    const params = asNodeWorkerEventParams(raw);
    if (params.sessionId === this.sessionId) {
      this.finishClose();
    }
  }

  private closeWithError(error: Error): void {
    if (this.readyState !== 1) {
      return;
    }
    // Nobody listens yet while the client is being created, and an "error"
    // event without a listener would be thrown as an uncaught exception.
    if (this.emitter.listenerCount("error") > 0) {
      this.emitter.emit("error", error);
    }
    this.finishClose();
  }

  private finishClose(): void {
    if (this.readyState !== 1) {
      return;
    }
    this.readyState = 3;
    for (const detach of this.detachParentListeners) {
      detach();
    }
    this.emitter.emit("close");
    this.emitter.removeAllListeners();
  }
}

function asNodeWorkerEventParams(raw: unknown): NodeWorkerEventParams {
  if (!isUnknownRecord(raw)) {
    return {};
  }
  const sessionId = raw["sessionId"];
  const message = raw["message"];
  return {
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    ...(typeof message === "string" ? { message } : {}),
  };
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function createNodeWorkerClient(
  parent: CdpClient,
  sessionId: string,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CdpClient> {
  const closed = parent.closedReason;
  if (closed !== undefined) {
    throw closed;
  }
  const transport = new NodeWorkerTransport(parent, sessionId);
  const client = await CdpClient.connect({
    url: `node-worker://${sessionId}`,
    transportFactory: (): Promise<CdpTransport> => Promise.resolve(transport),
    requestTimeoutMs,
  });
  // The parent closed while the client was created, such as when the target exits.
  const parentClosed = parent.closedReason;
  if (client.isClosed && parentClosed !== undefined) {
    throw parentClosed;
  }
  return client;
}
