import type { TLSSocket } from "node:tls";

import hdbTcp from "hdb/lib/protocol/tcp.js";

/** The options the driver's direct connection hands to hdb's socket factory. */
export interface ProbeSocketOptions {
  readonly host: string;
  readonly port: number;
  readonly ca: string;
  readonly useTLS: true;
  /** The name to verify the certificate against and send as SNI, when `host` is a local forward. */
  readonly servername?: string;
}

export type ProbeSocketFactory = (
  options: ProbeSocketOptions,
  onSecureConnect: () => void,
) => TLSSocket;

/** Whether `host:port` completes a TLS handshake within `timeoutMs`. */
export type TlsProbe = (
  host: string,
  port: number,
  certificate: string,
  timeoutMs: number,
) => Promise<boolean>;

/** Whether a local forward to `servername` completes a TLS handshake within `timeoutMs`. */
export type TunnelTlsProbe = (
  localPort: number,
  servername: string,
  certificate: string,
  timeoutMs: number,
) => Promise<boolean>;

/**
 * hdb's own factory, so the probe trusts exactly what the driver trusts: the
 * binding certificate plus hdb's bundled HANA Cloud roots (not Node's store),
 * with the same SNI. hdb mutates the options, hence the copy.
 */
const hdbSocketFactory: ProbeSocketFactory = (options, onSecureConnect) =>
  hdbTcp.connect({ ...options }, onSecureConnect);

function probeTls(
  options: ProbeSocketOptions,
  timeoutMs: number,
  connectSocket: ProbeSocketFactory,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: TLSSocket | undefined;
    const finish = (reachable: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(reachable);
    };
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    timer.unref();
    try {
      socket = connectSocket(options, () => {
        finish(true);
      });
    } catch {
      finish(false);
      return;
    }
    socket.once("error", () => {
      finish(false);
    });
  });
}

/**
 * True once a TLS handshake with `host:port` completes the way the driver's
 * direct connection would: same CA set, same SNI, same certificate checks
 * (including the process-wide `NODE_TLS_REJECT_UNAUTHORIZED` switch the
 * driver also obeys). No application data is sent and the socket is closed at
 * once. A refused connection, an endpoint that accepts TCP but never finishes
 * TLS (a TCP-intercepting proxy or firewall), a certificate that does not
 * verify, a socket that cannot be created, or no handshake within
 * `timeoutMs` all resolve `false`.
 */
export function probeTlsEndpoint(
  host: string,
  port: number,
  certificate: string,
  timeoutMs: number,
  connectSocket: ProbeSocketFactory = hdbSocketFactory,
): Promise<boolean> {
  return probeTls({ host, port, ca: certificate, useTLS: true }, timeoutMs, connectSocket);
}

/**
 * The same handshake through an SSH local forward, opened the way the
 * driver's tunneled connection is: to `127.0.0.1:<localPort>`, with
 * `servername` (the host the forward leads to) as SNI and as the name the
 * certificate must carry. A forward that still accepts TCP but whose process
 * hangs, or whose remote end is gone, never completes it.
 */
export function probeTunnelTls(
  localPort: number,
  servername: string,
  certificate: string,
  timeoutMs: number,
  connectSocket: ProbeSocketFactory = hdbSocketFactory,
): Promise<boolean> {
  return probeTls(
    { host: "127.0.0.1", port: localPort, ca: certificate, useTLS: true, servername },
    timeoutMs,
    connectSocket,
  );
}
