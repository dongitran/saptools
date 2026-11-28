import { DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS } from "../config.js";
import type { DriverConnectParams } from "../driver/types.js";
import { CfHanaError, errorMessage } from "../errors.js";

import { isConnectTimeoutFailure } from "./classifier.js";
import type { TlsProbe, TunnelTlsProbe } from "./reachability.js";

/** A TCP plus TLS handshake needs two or three round trips; this bounds the wait for a host that never answers. */
export const REACHABILITY_PROBE_TIMEOUT_MS = 3_000;
/**
 * Through a forward the handshake also waits for the SSH channel to open and
 * for the app container to connect to the host; and a forward wrongly judged
 * dead is stopped, also for any other run using it. So it gets more room.
 */
export const TUNNEL_PROBE_TIMEOUT_MS = 5_000;

/** The shortest connect timeout that keeps the automatic tunnel fallback for any timeout. */
export function fullFallbackTimeoutMs(): number {
  return Math.min(DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_TUNNEL_CANDIDATE_TIMEOUT_MS);
}

/**
 * A connect timeout the caller shortened (e.g. `--timeout 300`) can run out
 * while a perfectly good path is still setting up the HANA connection, so on
 * its own it says nothing about the host or a tunnel. Default and longer
 * timeouts do count as the path failing.
 */
export function isShortenedConnectTimeout(error: unknown, connectTimeoutMs: number): boolean {
  return isConnectTimeoutFailure(error) && connectTimeoutMs < fullFallbackTimeoutMs();
}

/**
 * A connect timeout normally means the host never answered, which is what an
 * IP allowlist looks like and what a tunnel fixes. But a shortened timeout can
 * also expire during the HANA handshake of a host that is perfectly reachable,
 * and a tunnel only adds latency - every candidate would fail the same way
 * after an SSH session was opened into it. Only in that caller-shortened case
 * is the host probed, with a real TLS handshake verified against the binding's
 * CA: a proxy that merely accepts TCP does not count.
 */
export async function isShortenedTimeoutOnReachableHost(
  error: unknown,
  directParams: DriverConnectParams,
  probe: TlsProbe,
): Promise<boolean> {
  if (!isShortenedConnectTimeout(error, directParams.connectTimeoutMs)) {
    return false;
  }
  return await probe(
    directParams.host,
    directParams.port,
    directParams.certificate,
    REACHABILITY_PROBE_TIMEOUT_MS,
  );
}

export function shortenedTimeoutNotice(host: string, timeoutMs: number): string {
  return (
    `${host} completed a TLS handshake within ${String(REACHABILITY_PROBE_TIMEOUT_MS)}ms, so the ` +
    `${String(timeoutMs)}ms connect timeout ran out during connection setup; skipped the SSH tunnel ` +
    `fallback. Raise --timeout (${String(fullFallbackTimeoutMs())}ms or more keeps the fallback) or ` +
    "pass --tunnel."
  );
}

/**
 * Whether the forward on `localPort` still carries a verified TLS handshake
 * through to the HANA host. A forward whose `cf ssh` process hangs, or whose
 * remote end is gone, still accepts TCP locally but never answers this.
 */
export async function tunnelAnswers(
  localPort: number,
  directParams: DriverConnectParams,
  probe: TunnelTlsProbe,
): Promise<boolean> {
  return await probe(localPort, directParams.host, directParams.certificate, TUNNEL_PROBE_TIMEOUT_MS);
}

export interface AnsweringTunnel {
  readonly app: string;
  readonly localPort: number;
  /** Recorded before this attempt, rather than opened by it. */
  readonly cached: boolean;
}

/**
 * The shortened connect timeout that ran out through a tunnel which answers,
 * so the tunnel is kept and the caller is told what would help instead. The
 * message still starts with the driver's own timeout message.
 */
export function answeringTunnelTimeoutError(error: unknown, tunnel: AnsweringTunnel): CfHanaError {
  const via = `via ${tunnel.app} (127.0.0.1:${String(tunnel.localPort)})`;
  const message = tunnel.cached
    ? `${errorMessage(error)} through the cached SSH tunnel ${via}. The tunnel still completes a TLS ` +
      "handshake with the host, so the timeout ran out during connection setup: raise --timeout, or " +
      "pass --refresh-tunnel to replace the tunnel."
    : `${errorMessage(error)} through a new SSH tunnel ${via}. The tunnel completes a TLS handshake with ` +
      "the host, so the timeout ran out during connection setup: raise --timeout. The tunnel is kept " +
      "for the next run.";
  return new CfHanaError("TIMEOUT", message, { cause: error });
}
