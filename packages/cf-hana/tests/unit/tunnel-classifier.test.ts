import { describe, expect, it } from "vitest";

import { CfHanaError, QueryError } from "../../src/errors.js";
import { isConnectivityFailure, isUnattributedQueryFailure } from "../../src/tunnel/classifier.js";

function openConnError(): Error {
  return Object.assign(
    new Error(
      "Could not connect to any host: [ hana.example.internal:443 - " +
        "Client network socket disconnected before secure TLS connection " +
        "was established ]",
    ),
    { code: "EHDBOPENCONN" },
  );
}

/** hdb's error once every host failed (lib/protocol/ConnectionManager.js), one cause per host. */
function openConnErrorFor(...causes: readonly string[]): Error {
  const hosts = causes.map((cause, index) => ` [ hana-${String(index)}.example.internal:443 - ${cause} ]`);
  return Object.assign(new Error(`Could not connect to any host:${hosts.join("")}`), { code: "EHDBOPENCONN" });
}

/** The driver's wrapping of a failed login (src/driver/hdb.ts). */
function driverConnectError(cause: Error): CfHanaError {
  return new CfHanaError("CONNECTION", `Failed to connect to HANA: ${cause.message}`, { cause });
}

describe("isConnectivityFailure by the cause hdb reports for the host", () => {
  it.each([
    ["refused", "connect ECONNREFUSED 10.0.0.1:443"],
    ["host unreachable", "connect EHOSTUNREACH 10.0.0.1:443"],
    ["network unreachable", "connect ENETUNREACH 2001:db8::1:443"],
    ["name not found", "getaddrinfo ENOTFOUND hana-0.example.internal"],
    ["name lookup failed for now", "getaddrinfo EAI_AGAIN hana-0.example.internal"],
    ["TCP connect timed out", "connect ETIMEDOUT 10.0.0.1:443"],
    // Node's AggregateError, when every address of the host failed, has no message.
    ["every address failed", ""],
    ["reset during the TLS handshake", "read ECONNRESET"],
    ["closed before the TLS handshake", "Client network socket disconnected before secure TLS connection was established"],
    // A TLS-inspecting proxy on the direct path, which a tunnel goes around, presents its own certificate.
    ["certificate that does not verify", "self-signed certificate in certificate chain"],
  ])("counts a host that failed before the TLS handshake completed (%s)", (_label, cause) => {
    expect(isConnectivityFailure(driverConnectError(openConnErrorFor(cause)))).toBe(true);
  });

  // hdb sends its first request only after the TLS handshake: the host answered, so a
  // tunnel into another app cannot help and only adds SSH sessions.
  it.each([
    ["no initialization reply", "No initialization reply received within 5 sec"],
    ["no initialization reply within a timeout under a second", "No initialization reply received within 0 sec"],
    ["an initialization reply too short to read", "Invalid initialization reply"],
  ])("does not count a host that answered the TLS handshake (%s)", (_label, cause) => {
    expect(isConnectivityFailure(driverConnectError(openConnErrorFor(cause)))).toBe(false);
  });

  it("does not count a failure where one host answered the TLS handshake and another refused", () => {
    const error = openConnErrorFor("connect ECONNREFUSED 10.0.0.1:443", "No initialization reply received within 5 sec");

    expect(isConnectivityFailure(driverConnectError(error))).toBe(false);
  });

  it("reads the host's cause through a nested wrapping too", () => {
    const inner = driverConnectError(openConnErrorFor("No initialization reply received within 5 sec"));
    const outer = new CfHanaError("CONNECTION", "wrapped twice", { cause: inner });

    expect(isConnectivityFailure(outer)).toBe(false);
  });
});

describe("isConnectivityFailure", () => {
  it("matches a CfHanaError wrapping a real EHDBOPENCONN cause", () => {
    const error = new CfHanaError(
      "CONNECTION",
      `Failed to connect to HANA: ${openConnError().message}`,
      { cause: openConnError() },
    );
    expect(isConnectivityFailure(error)).toBe(true);
  });

  it("matches the connect-phase timeout message", () => {
    const error = new CfHanaError("TIMEOUT", "HANA connection timed out after 60000ms");
    expect(isConnectivityFailure(error)).toBe(true);
  });

  it("walks one extra level of nested cause defensively", () => {
    const inner = new CfHanaError("CONNECTION", "wrapped once", {
      cause: openConnError(),
    });
    const outer = new CfHanaError("CONNECTION", "wrapped twice", { cause: inner });
    expect(isConnectivityFailure(outer)).toBe(true);
  });

  it("does not match the unrelated query-phase timeout (same code, different message)", () => {
    const error = new CfHanaError("TIMEOUT", "Statement timed out after 20ms");
    expect(isConnectivityFailure(error)).toBe(false);
  });

  it("does not match an auth/privilege QueryError with a numeric database code", () => {
    const error = new QueryError("insufficient privilege: not authorized", {
      databaseCode: 258,
    });
    expect(isConnectivityFailure(error)).toBe(false);
  });

  it("does not match a CONNECTION-coded error whose cause carries no EHDBOPENCONN code", () => {
    const error = new CfHanaError("CONNECTION", "Failed to connect to HANA: other reason", {
      cause: new Error("other reason"),
    });
    expect(isConnectivityFailure(error)).toBe(false);
  });

  it("does not match a CONNECTION-coded error with no cause at all", () => {
    const error = new CfHanaError("CONNECTION", "Failed to connect to HANA: mystery");
    expect(isConnectivityFailure(error)).toBe(false);
  });

  it("does not match a non-CfHanaError value", () => {
    expect(isConnectivityFailure(new Error("plain error"))).toBe(false);
    expect(isConnectivityFailure("just a string")).toBe(false);
    expect(isConnectivityFailure(undefined)).toBe(false);
  });
});

describe("isUnattributedQueryFailure", () => {
  it("matches a QueryError carrying neither a databaseCode nor a sqlState", () => {
    const error = new QueryError("connection reset");
    expect(isUnattributedQueryFailure(error)).toBe(true);
  });

  it("does not match a QueryError with a numeric databaseCode (a genuine HANA rejection)", () => {
    const error = new QueryError("invalid schema name", { databaseCode: 362 });
    expect(isUnattributedQueryFailure(error)).toBe(false);
  });

  it("does not match a QueryError with a sqlState", () => {
    const error = new QueryError("invalid schema name", { sqlState: "42000" });
    expect(isUnattributedQueryFailure(error)).toBe(false);
  });

  it("does not match a non-QueryError value", () => {
    expect(isUnattributedQueryFailure(new CfHanaError("CONNECTION", "x"))).toBe(false);
    expect(isUnattributedQueryFailure(new Error("plain error"))).toBe(false);
    expect(isUnattributedQueryFailure(undefined)).toBe(false);
  });
});
