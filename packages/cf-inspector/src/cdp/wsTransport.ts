import { WebSocket } from "ws";

import { CfInspectorError } from "../types.js";

import type { CdpTransport, CdpTransportEventMap } from "./client.js";

export interface WsTransportOptions {
  readonly connectTimeoutMs?: number;
  /** Aborting drops the handshake still in flight, which rejects with `ABORTED`. */
  readonly signal?: AbortSignal;
}

/**
 * Largest CDP message accepted, about the longest string V8 can decode. `ws`
 * closes the connection on anything above its 100 MiB default, and a closed
 * connection leaves a paused worker thread paused for good, so a capture of a
 * very large string must be received rather than refused.
 */
export const MAX_CDP_MESSAGE_BYTES = 512 * 1024 * 1024;

/**
 * How long `close()` waits for the inspector to answer the close frame before
 * it drops the connection. `ws` alone waits 30 s, and an inspector that is
 * still sending the scripts it has loaded answers only after them, which kept
 * the process alive that long after a signal.
 */
const CLOSE_GRACE_MS = 1_000;

export async function wsTransportFactory(
  url: string,
  options: WsTransportOptions = {},
): Promise<CdpTransport> {
  const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: MAX_CDP_MESSAGE_BYTES });
  await waitForOpen(socket, url, options.connectTimeoutMs, options.signal);
  // Keyed by `(event, listener)` — registering the same listener function for
  // two different events must produce two distinct wrappers; otherwise `off`
  // for one event would unsubscribe the wrong wrapper.
  const wrappers = new Map<keyof CdpTransportEventMap, WeakMap<object, (...args: unknown[]) => void>>();

  function wrappersFor(event: keyof CdpTransportEventMap): WeakMap<object, (...args: unknown[]) => void> {
    const existing = wrappers.get(event);
    if (existing !== undefined) {
      return existing;
    }
    const created = new WeakMap<object, (...args: unknown[]) => void>();
    wrappers.set(event, created);
    return created;
  }

  return {
    send(payload: string): void {
      socket.send(payload);
    },
    close(): void {
      closeWithinGrace(socket);
    },
    get readyState(): number {
      return socket.readyState;
    },
    on(event, listener): void {
      const wrapped = wrapListener(event, listener);
      wrappersFor(event).set(listener, wrapped);
      socket.on(event, wrapped);
    },
    off(event, listener): void {
      const wrapped = wrappersFor(event).get(listener);
      if (!wrapped) {
        return;
      }
      socket.off(event, wrapped);
    },
  };
}

/** Sends the close frame, and drops the connection if it is not answered in time. */
function closeWithinGrace(socket: WebSocket): void {
  socket.close();
  if (socket.readyState === WebSocket.CLOSED) {
    return;
  }
  const timer = setTimeout(() => {
    socket.terminate();
  }, CLOSE_GRACE_MS);
  timer.unref();
  socket.once("close", () => {
    clearTimeout(timer);
  });
}

async function waitForOpen(
  socket: WebSocket,
  url: string,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      socket.off("open", onOpen);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
    const onOpen = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new CfInspectorError(
          "INSPECTOR_CONNECTION_FAILED",
          `Failed to connect to inspector at ${url}: ${err.message}`,
        ),
      );
    };
    /** Drops the handshake still in flight and rejects with `error`. */
    const drop = (error: CfInspectorError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      // Absorb the 'error' event that ws emits asynchronously when terminate()
      // races an in-flight handshake. Without this swallower the post-cleanup
      // error becomes an unhandled exception.
      socket.on("error", () => {
        // swallow
      });
      try {
        socket.terminate();
      } catch {
        // best-effort
      }
      reject(error);
    };
    const onAbort = (): void => {
      drop(new CfInspectorError("ABORTED", `Interrupted while connecting to the inspector at ${url}`));
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      drop(new CfInspectorError(
        "INSPECTOR_CONNECTION_FAILED",
        `WebSocket handshake to ${url} timed out after ${timeoutMs.toString()}ms`,
      ));
    }, timeoutMs);
    socket.once("open", onOpen);
    socket.once("error", onError);
    if (signal?.aborted === true) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function wrapListener<E extends keyof CdpTransportEventMap>(
  event: E,
  listener: CdpTransportEventMap[E],
): (...args: unknown[]) => void {
  if (event === "message") {
    const wrapped = (data: Buffer): void => {
      (listener as CdpTransportEventMap["message"])(data.toString("utf8"));
    };
    return wrapped as (...args: unknown[]) => void;
  }
  if (event === "close") {
    const wrapped = (): void => {
      (listener as CdpTransportEventMap["close"])();
    };
    return wrapped;
  }
  const wrapped = (err: Error): void => {
    (listener as CdpTransportEventMap["error"])(err);
  };
  return wrapped as (...args: unknown[]) => void;
}
