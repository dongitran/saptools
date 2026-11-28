import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

/**
 * True once a TLS handshake with `host:port` completes and the server
 * certificate verifies for `host` against `certificate` (the binding's CA,
 * exactly what the driver trusts; the system store when it is empty). No
 * application data is sent and the socket is closed at once. A refused
 * connection, an endpoint that accepts TCP but never finishes TLS (a
 * TCP-intercepting proxy or firewall), a certificate that does not verify, or
 * no handshake within `timeoutMs` all resolve `false`.
 */
export function probeTlsEndpoint(
  host: string,
  port: number,
  certificate: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = tlsConnect({
      host,
      port,
      // SNI must name a host, never an IP literal.
      ...(isIP(host) === 0 ? { servername: host } : {}),
      ...(certificate.length > 0 ? { ca: certificate } : {}),
    });
    const finish = (reachable: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reachable);
    };
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    timer.unref();
    socket.once("secureConnect", () => {
      finish(true);
    });
    socket.once("error", () => {
      finish(false);
    });
  });
}
