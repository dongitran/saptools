import { describe, expect, it } from "vitest";

import { formatCliError } from "../../src/cli/errors.js";
import { CfInspectorError } from "../../src/types.js";

class CodedError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

describe("formatCliError", () => {
  it("keeps the code and detail of a cf-inspector error", () => {
    const error = new CfInspectorError("CDP_REQUEST_FAILED", "CDP request 7 failed: boom", "{\"code\":-32000}");
    expect(formatCliError(error)).toBe(
      "Error [CDP_REQUEST_FAILED]: CDP request 7 failed: boom\n  detail: {\"code\":-32000}\n",
    );
  });

  it("shows the code of an error from another package, such as the tunnel", () => {
    expect(formatCliError(new CodedError("SSH_NOT_ENABLED", "SSH is disabled for the app")))
      .toBe("Error [SSH_NOT_ENABLED]: SSH is disabled for the app\n");
  });

  it("prints a plain error and a thrown non-error value as before", () => {
    expect(formatCliError(new Error("plain failure"))).toBe("Error: plain failure\n");
    expect(formatCliError("text thrown")).toBe("Error: text thrown\n");
  });

  it("lists every error inside an AggregateError and its cause", () => {
    const startup = new CodedError("TUNNEL_NOT_READY", "Tunnel did not become ready");
    const error = new AggregateError(
      [new CodedError("TUNNEL_TERMINATION_FAILED", "Tunnel process 4242 is still running"), new Error("state file busy")],
      "Debugger startup failed and resource cleanup was incomplete",
      { cause: startup },
    );
    expect(formatCliError(error)).toBe([
      "Error: Debugger startup failed and resource cleanup was incomplete",
      "  cause [TUNNEL_NOT_READY]: Tunnel did not become ready",
      "  error [TUNNEL_TERMINATION_FAILED]: Tunnel process 4242 is still running",
      "  error: state file busy",
      "",
    ].join("\n"));
  });
});
