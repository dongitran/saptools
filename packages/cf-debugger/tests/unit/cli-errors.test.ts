import { describe, expect, it } from "vitest";

import {
  CLEANUP_FAILURE_EXIT_CODE,
  CleanupFailureError,
  cliErrorExitCode,
  describeCliError,
  describeStopFailure,
  hasTunnelTerminationFailure,
  stopAllExitCode,
} from "../../src/cli-errors.js";
import { CfDebuggerError } from "../../src/types.js";

describe("CLI error exit codes", () => {
  it("maps incomplete tunnel cleanup to its dedicated nonzero code", () => {
    const failure = new CfDebuggerError(
      "TUNNEL_TERMINATION_FAILED",
      "tunnel remains alive",
    );

    expect(hasTunnelTerminationFailure(failure)).toBe(true);
    expect(cliErrorExitCode(failure)).toBe(CLEANUP_FAILURE_EXIT_CODE);
    expect(CLEANUP_FAILURE_EXIT_CODE).toBe(70);
  });

  it("finds cleanup failure nested under the original startup error", () => {
    const failure = new AggregateError([
      new CfDebuggerError("CF_LOGIN_FAILED", "login failed"),
      new CfDebuggerError("TUNNEL_TERMINATION_FAILED", "cleanup failed"),
    ]);

    expect(cliErrorExitCode(failure)).toBe(70);
  });

  it("maps every incomplete failed-startup cleanup to the cleanup exit code", () => {
    const failure = new CleanupFailureError(
      [
        new CfDebuggerError("CF_LOGIN_FAILED", "login failed"),
        Object.assign(new Error("CF home removal failed"), { code: "EACCES" }),
      ],
      new Error("CF home removal failed"),
    );

    expect(cliErrorExitCode(failure)).toBe(70);
  });

  it("keeps caller abort and ordinary failures distinct", () => {
    expect(cliErrorExitCode(new CfDebuggerError("ABORTED", "cancelled"))).toBe(130);
    expect(cliErrorExitCode(new CfDebuggerError("UNKNOWN_REGION", "bad region"))).toBe(1);
  });

  it.each([129, 130, 143])("preserves a signal-specific exit code %i attached at the CLI boundary", (code) => {
    const failure = new CfDebuggerError("ABORTED", "cancelled");
    Reflect.set(failure, "cliExitCode", code);

    expect(cliErrorExitCode(failure)).toBe(code);
  });

  it("describes a failed stop with each step that did not finish", () => {
    const failure = new AggregateError(
      [new CfDebuggerError("CF_HOME_CLEANUP_FAILED", "home kept"), new Error("lock busy")],
      "Debugger disposal failed",
    );

    expect(describeStopFailure(failure)).toBe(
      "Error during stop: Debugger disposal failed\n" +
        "  Error [CF_HOME_CLEANUP_FAILED]: home kept\n" +
        "  Error: lock busy\n",
    );
    expect(describeStopFailure(new Error("plain"))).toBe("Error during stop: plain\n");
    expect(describeStopFailure(new CfDebuggerError("CF_HOME_CLEANUP_FAILED", "home kept"))).toBe(
      "Error [CF_HOME_CLEANUP_FAILED] during stop: home kept\n",
    );
  });

  it("reports an incomplete cleanup ahead of the signal that started the stop", () => {
    const failure = new CleanupFailureError(
      [new CfDebuggerError("ABORTED", "cancelled"), new CfDebuggerError("CF_HOME_CLEANUP_FAILED", "kept")],
      undefined,
    );
    Reflect.set(failure, "cliExitCode", 129);

    expect(cliErrorExitCode(failure)).toBe(CLEANUP_FAILURE_EXIT_CODE);
  });

  it("describes a cleanup failure with the original error and every incomplete cleanup step", () => {
    const homeCleanup = new CfDebuggerError(
      "CF_HOME_CLEANUP_FAILED",
      "Session CF home /tmp/home-a could not be deleted; run cf-debugger doctor --cleanup.",
    );
    // Mirrors cleanupFailedStartup: the startup error first, then what cleanup could not finish.
    const failure = new CleanupFailureError(
      [
        new CfDebuggerError("CF_AUTH_FAILED", "cf auth failed. Check SAP_EMAIL and SAP_PASSWORD before retrying"),
        new AggregateError([homeCleanup, new Error("lock file could not be released")], "cleanup failed"),
      ],
      homeCleanup,
    );

    expect(describeCliError(failure)).toBe(
      "Error [CF_AUTH_FAILED]: cf auth failed. Check SAP_EMAIL and SAP_PASSWORD before retrying\n" +
        "Error: Debugger startup failed and resource cleanup was incomplete:\n" +
        "  Error [CF_HOME_CLEANUP_FAILED]: Session CF home /tmp/home-a could not be deleted; " +
        "run cf-debugger doctor --cleanup.\n" +
        "  Error: lock file could not be released\n",
    );
    expect(cliErrorExitCode(failure)).toBe(CLEANUP_FAILURE_EXIT_CODE);
  });

  it("uses the cleanup-failure exit code for stop --all when any cleanup failed", () => {
    expect(stopAllExitCode([
      new CfDebuggerError("SESSION_NOT_FOUND", "gone"),
      new CfDebuggerError("TUNNEL_TERMINATION_FAILED", "still alive"),
    ])).toBe(CLEANUP_FAILURE_EXIT_CODE);
    expect(stopAllExitCode([new CfDebuggerError("SESSION_NOT_FOUND", "gone")])).toBe(1);
    expect(stopAllExitCode([])).toBeUndefined();
  });

  it("exits 70 from stop --all when a stopped session kept its credential-bearing home", () => {
    // A retained home outranks an ordinary failure, as an incomplete cleanup does everywhere else.
    expect(stopAllExitCode([], true)).toBe(CLEANUP_FAILURE_EXIT_CODE);
    expect(stopAllExitCode([new CfDebuggerError("SESSION_NOT_FOUND", "gone")], true))
      .toBe(CLEANUP_FAILURE_EXIT_CODE);
    expect(stopAllExitCode([], false)).toBeUndefined();
  });
});
