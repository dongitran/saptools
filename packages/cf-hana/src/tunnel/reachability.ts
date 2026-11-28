import type { TLSSocket } from "node:tls";

import hdbTcp from "hdb/lib/protocol/tcp.js";

/** The options the driver's direct connection hands to hdb's socket factory. */
export interface ProbeSocketOptions {
  readonly host: string;
  readonly port: number;
  readonly ca: string;
  readonly useTLS: true;
}

export type ProbeSocketFactory = (
  options: ProbeSocketOptions,
  onSecureConnect: () => void,
) => TLSSocket;

/**
 * hdb's own factory, so the probe trusts exactly what the driver trusts: the
 * binding certificate plus hdb's bundled HANA Cloud roots (not Node's store),
 * with the same SNI. hdb mutates the options, hence the copy.
 */
const hdbSocketFactory: ProbeSocketFactory = (options, onSecureConnect) =>
  hdbTcp.connect({ ...options }, onSecureConnect);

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
      socket = connectSocket({ host, port, ca: certificate, useTLS: true }, () => {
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
