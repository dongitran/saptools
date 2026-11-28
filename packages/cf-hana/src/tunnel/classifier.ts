import { CfHanaError, QueryError } from "../errors.js";

const CONNECT_TIMEOUT_MESSAGE = "HANA connection timed out";
const OPEN_CONNECTION_CODE = "EHDBOPENCONN";
const MAX_CAUSE_DEPTH = 5;
/**
 * The causes in hdb's "Could not connect to any host: [ host:port - cause ]"
 * that only arise once a host completed the TLS handshake: hdb sends its
 * first request from the handshake's callback, then fails the host when no
 * reply comes in time or the reply is too short (lib/protocol/Connection.js).
 * hdb keeps only the message of each host's error.
 */
const ANSWERED_HOST_CAUSE =
  / - (?:No initialization reply received within \d+ sec|Invalid initialization reply) \]/;

function causeCode(value: object): unknown {
  return "code" in value ? value.code : undefined;
}

function causeOf(value: object): unknown {
  return "cause" in value ? value.cause : undefined;
}

function messageOf(value: object): string {
  return "message" in value && typeof value.message === "string" ? value.message : "";
}

function findOpenConnectionError(value: unknown, depth: number): object | undefined {
  if (depth > MAX_CAUSE_DEPTH || typeof value !== "object" || value === null) {
    return undefined;
  }
  if (causeCode(value) === OPEN_CONNECTION_CODE) {
    return value;
  }
  return findOpenConnectionError(causeOf(value), depth + 1);
}

/**
 * A host refused, unreachable or unknown, a TCP connect that timed out, and a
 * socket that failed or closed before its TLS handshake completed all leave
 * no host that answered. A slow server that completed the handshake does: a
 * busy HANA hit hdb's initialization timeout this way, and the fallback then
 * opened SSH sessions into other apps for a host it could already reach.
 */
function noHostAnswered(openConnectionError: object): boolean {
  return !ANSWERED_HOST_CAUSE.test(messageOf(openConnectionError));
}

/** True only for the connect-phase timeout, never the query-phase one that shares its code. */
export function isConnectTimeoutFailure(error: unknown): boolean {
  return (
    error instanceof CfHanaError &&
    error.code === "TIMEOUT" &&
    error.message.includes(CONNECT_TIMEOUT_MESSAGE)
  );
}

/**
 * True only for a failure to establish the initial HANA socket — never for
 * an authentication, privilege, or query failure (all reached structurally
 * after a socket already opened), never for a host that completed the TLS
 * handshake and then failed hdb's first exchange, and never for the
 * unrelated query-phase timeout that shares the same `TIMEOUT` code as the
 * connect-phase one.
 */
export function isConnectivityFailure(error: unknown): boolean {
  if (!(error instanceof CfHanaError)) {
    return false;
  }
  if (error.code === "TIMEOUT") {
    return isConnectTimeoutFailure(error);
  }
  if (error.code !== "CONNECTION") {
    return false;
  }
  const openConnectionError = findOpenConnectionError(error.cause, 0);
  return openConnectionError !== undefined && noHostAnswered(openConnectionError);
}

/**
 * A `QueryError` — typically from a freshly-opened connection's own
 * post-connect setup, e.g. `SET SCHEMA` — that carries neither a
 * `databaseCode` nor a `sqlState` never got a genuine SQL-level response
 * from HANA. It looks like a transport-level failure (the connection died
 * right after opening) disguised as a `QueryError`, not an actionable
 * rejection like "schema not found" or "insufficient privilege" (both of
 * which always carry one of these). A tunnel whose own setup handshake
 * fails this way isn't meaningfully "ready" and should not be cached as such.
 */
export function isUnattributedQueryFailure(error: unknown): boolean {
  return (
    error instanceof QueryError && error.databaseCode === undefined && error.sqlState === undefined
  );
}
