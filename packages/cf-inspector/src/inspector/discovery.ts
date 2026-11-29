import { request } from "node:http";
import { performance } from "node:perf_hooks";

import { CfInspectorError } from "../types.js";

export interface InspectorTarget {
  readonly description: string;
  readonly devtoolsFrontendUrl?: string;
  readonly faviconUrl?: string;
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly url: string;
  readonly webSocketDebuggerUrl: string;
}

export interface InspectorVersion {
  readonly browser: string;
  readonly protocolVersion: string;
}

export interface InspectorKeepaliveOptions {
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly failureThreshold?: number;
  readonly probe?: () => Promise<unknown>;
}

export interface InspectorKeepalive {
  readonly failure: Promise<never>;
  cancel(): void;
}

interface NodeSystemError extends Error {
  readonly code?: string;
  readonly syscall?: string;
  readonly address?: string;
  readonly port?: number;
}

class InvalidDiscoveryPayloadError extends CfInspectorError {}

const MAX_TCP_PORT = 65_535;

/** The discovery endpoint at `path`; a host or port that no URL can hold is a coded error. */
function discoveryUrl(host: string, port: number, path: string): string {
  if (!Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
    throw new CfInspectorError(
      "INVALID_ARGUMENT",
      `Invalid inspector port ${String(port)}: expected an integer from 1 to ${MAX_TCP_PORT.toString()}`,
    );
  }
  return `http://${urlHost(host)}:${port.toString()}${path}`;
}

/**
 * The host as a URL holds it, an IPv6 address in brackets. A host that would
 * not stay a host in the URL, as one with a space, slash, or port in it, is a
 * coded error rather than a failure retried until the timeout.
 */
function urlHost(host: string): string {
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  let parsed: URL | undefined;
  try {
    parsed = new URL(`http://${bracketed}:1`);
  } catch {
    parsed = undefined;
  }
  const keepsHost = parsed?.port === "1" && parsed.pathname === "/" &&
    parsed.username === "" && parsed.search === "" && parsed.hash === "";
  if (!keepsHost) {
    throw new CfInspectorError(
      "INVALID_ARGUMENT",
      `Invalid inspector host "${host}": expected a host name or an IP address, without a port`,
    );
  }
  return bracketed;
}

/** The error of a connection attempt that was stopped through its signal. */
export function connectAbortedError(): CfInspectorError {
  return new CfInspectorError("ABORTED", "Interrupted while connecting to the inspector");
}

/** Read through a call so that a check after an `await` is not narrowed away. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Waits `ms`, or less when `signal` aborts first. */
async function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

async function fetchJson<T>(url: string, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;

  while (performance.now() < deadline) {
    if (isAborted(signal)) {
      throw connectAbortedError();
    }
    try {
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        break;
      }
      return await requestJson<T>(url, { attemptTimeoutMs: Math.min(2000, remainingMs), timeoutMs, signal });
    } catch (err: unknown) {
      if (isAborted(signal)) {
        throw connectAbortedError();
      }
      if (err instanceof InvalidDiscoveryPayloadError) {
        throw err;
      }
      lastError = err;
      const now = performance.now();
      if (now < deadline) {
        await pause(Math.min(1000, deadline - now), signal);
      }
    }
  }

  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new CfInspectorError("INSPECTOR_DISCOVERY_FAILED", `Inspector discovery at ${url} timed out after ${timeoutMs.toString()}ms`);
}

interface JsonAttempt {
  readonly attemptTimeoutMs: number;
  /** The whole discovery's timeout, for the message. */
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
}

/** One GET of `url`, parsed as JSON. */
async function requestJson<T>(url: string, { attemptTimeoutMs, timeoutMs, signal }: JsonAttempt): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const req = request(url, { method: "GET", ...(signal === undefined ? {} : { signal }) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          resolve(parseJsonResponse(chunks) as T);
        } catch (err: unknown) {
          reject(parseDiscoveryError(url, err));
        }
      });
      res.on("error", (err) => {
        reject(newDiscoveryError(`Inspector discovery response error: ${err.message}`));
      });
    });
    req.setTimeout(attemptTimeoutMs, () => {
      req.destroy(
        new CfInspectorError(
          "INSPECTOR_DISCOVERY_FAILED",
          `Inspector discovery at ${url} timed out after ${timeoutMs.toString()}ms`,
        ),
      );
    });
    req.on("error", (err) => {
      if (isAborted(signal)) {
        reject(connectAbortedError());
        return;
      }
      reject(err instanceof CfInspectorError ? err : formatDiscoveryRequestError(url, err));
    });
    req.end();
  });
}

function isNodeSystemError(err: unknown): err is NodeSystemError {
  return err instanceof Error;
}

function isConnectionRefusedOrUnreachable(code: string | undefined): boolean {
  return code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH";
}

function formatEndpoint(url: string, err: NodeSystemError): string {
  if (typeof err.address === "string" && typeof err.port === "number") {
    return `${err.address}:${err.port.toString()}`;
  }
  const parsed = new URL(url);
  return parsed.host;
}

function formatDiscoveryRequestError(url: string, err: unknown): CfInspectorError {
  const detail = err instanceof Error ? err.message : String(err);
  if (!isNodeSystemError(err) || !isConnectionRefusedOrUnreachable(err.code)) {
    return new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `Inspector discovery at ${url} failed: ${detail}`,
    );
  }
  const endpoint = formatEndpoint(url, err);
  return new CfInspectorError(
    "INSPECTOR_DISCOVERY_FAILED",
    `Cannot reach Node inspector discovery at ${url}. Nothing is listening on ${endpoint}, or the inspector tunnel is stale/closed. Restart the local inspector or tunnel and retry. If this port came from cf-debugger, stop the stale session and start a fresh tunnel, or run cf-inspector with --app/--region/--org/--space so it can open a tunnel.`,
    detail,
  );
}

function parseJsonResponse(chunks: readonly Buffer[]): unknown {
  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(text) as unknown;
}

function parseDiscoveryError(url: string, err: unknown): CfInspectorError {
  const message = err instanceof Error ? err.message : String(err);
  return new InvalidDiscoveryPayloadError(
    "INSPECTOR_DISCOVERY_FAILED",
    `Failed to parse inspector discovery response from ${url}: ${message}`,
  );
}

function newDiscoveryError(message: string): CfInspectorError {
  return new CfInspectorError("INSPECTOR_DISCOVERY_FAILED", message);
}

function toInspectorTarget(value: unknown, source: string): InspectorTarget {
  if (typeof value !== "object" || value === null) {
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `Inspector target is not an object in ${source}`,
    );
  }
  const candidate = value as Record<string, unknown>;
  const webSocketDebuggerUrl = candidate["webSocketDebuggerUrl"];
  if (typeof webSocketDebuggerUrl !== "string" || webSocketDebuggerUrl.length === 0) {
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `Inspector target is missing webSocketDebuggerUrl in ${source}`,
    );
  }
  return {
    description: typeof candidate["description"] === "string" ? candidate["description"] : "",
    id: typeof candidate["id"] === "string" ? candidate["id"] : "",
    title: typeof candidate["title"] === "string" ? candidate["title"] : "",
    type: typeof candidate["type"] === "string" ? candidate["type"] : "",
    url: typeof candidate["url"] === "string" ? candidate["url"] : "",
    webSocketDebuggerUrl,
    ...(typeof candidate["devtoolsFrontendUrl"] === "string"
      ? { devtoolsFrontendUrl: candidate["devtoolsFrontendUrl"] }
      : {}),
    ...(typeof candidate["faviconUrl"] === "string" ? { faviconUrl: candidate["faviconUrl"] } : {}),
  };
}

/**
 * Reads the targets from `/json/list`, retrying until `timeoutMs`. An abort
 * through `signal` stops it at once with an `ABORTED` error.
 */
export async function discoverInspectorTargets(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<readonly InspectorTarget[]> {
  const url = discoveryUrl(host, port, "/json/list");
  const raw = await fetchJson<unknown>(url, timeoutMs, signal);
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `No inspector targets returned from ${url}`,
    );
  }
  return raw.map((entry, idx): InspectorTarget => toInspectorTarget(entry, `${url}[${idx.toString()}]`));
}

function readVersionField(value: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  return undefined;
}

/** Reads `/json/version`; like `discoverInspectorTargets`, it stops at once on an abort. */
export async function fetchInspectorVersion(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<InspectorVersion> {
  const url = discoveryUrl(host, port, "/json/version");
  const raw = await fetchJson<unknown>(url, timeoutMs, signal);
  if (typeof raw !== "object" || raw === null) {
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `Unexpected /json/version response from ${url}`,
    );
  }
  const value = raw as Record<string, unknown>;
  const browser = readVersionField(value, "Browser", "browser");
  const protocolVersion = readVersionField(value, "Protocol-Version", "protocolVersion");
  if (browser === undefined || protocolVersion === undefined) {
    throw new CfInspectorError(
      "INSPECTOR_DISCOVERY_FAILED",
      `Unexpected /json/version response from ${url}`,
    );
  }
  return { browser, protocolVersion };
}

export function startInspectorKeepalive(
  host: string,
  port: number,
  options: InspectorKeepaliveOptions = {},
): InspectorKeepalive {
  const intervalMs = options.intervalMs ?? 10_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 2_000;
  const failureThreshold = options.failureThreshold ?? 3;
  const probe = options.probe ?? (async (): Promise<unknown> =>
    await fetchInspectorVersion(host, port, probeTimeoutMs));
  let cancelled = false;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectFailure: ((error: Error) => void) | undefined;
  const failure = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject;
  });
  // A caller that never awaits `failure` must not get an unhandled rejection.
  failure.catch(() => {
    // Observed by the caller through `failure` itself, when it awaits it.
  });
  const schedule = (): void => {
    if (cancelled) {
      return;
    }
    timer = setTimeout(() => {
      void runProbe();
    }, intervalMs);
  };
  const runProbe = async (): Promise<void> => {
    try {
      await probe();
      consecutiveFailures = 0;
    } catch (error: unknown) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= failureThreshold) {
        cancelled = true;
        const detail = error instanceof Error ? error.message : String(error);
        rejectFailure?.(new CfInspectorError(
          "INSPECTOR_CONNECTION_FAILED",
          `Inspector tunnel ${host}:${port.toString()} failed ${failureThreshold.toString()} consecutive keepalive probes and is no longer round-tripping. Retry the command after restarting or investigating the owning tunnel session.`,
          detail,
        ));
        return;
      }
    }
    schedule();
  };
  schedule();
  return {
    failure,
    cancel: (): void => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    },
  };
}
