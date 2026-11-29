import { describe, expect, it } from "vitest";

import { internalsForTesting as snapshotInternals } from "../../src/cli/commands/snapshot.js";
import { CfInspectorError } from "../../src/types.js";

describe("the timeout of a snapshot that skipped hits", () => {
  it("names the whole --timeout, not what was left of it for the last wait", () => {
    const error = new CfInspectorError(
      "BREAKPOINT_NOT_HIT",
      "Timed out waiting for a matching pause in any isolate after 99ms",
    );
    const reported = snapshotInternals.timeoutAfterSkippedHits(error, 4_000, 8);
    expect(reported.code).toBe("BREAKPOINT_NOT_HIT");
    expect(reported.message).toBe(
      "Timed out waiting for a matching pause in any isolate after 4000ms; 8 hits were skipped, as their workers were terminated while they were captured",
    );
  });

  it("does the same for a pause elsewhere that lasted past the timeout", () => {
    // The race passes on what is left of the deadline, a fractional number.
    const error = new CfInspectorError(
      "UNRELATED_PAUSE_TIMEOUT",
      "Target stayed paused by another debugger event before this command's breakpoint could hit within 153.901433ms",
      "pause detail",
    );
    const reported = snapshotInternals.timeoutAfterSkippedHits(error, 4_000, 1);
    expect(reported.code).toBe("UNRELATED_PAUSE_TIMEOUT");
    expect(reported.message).toBe(
      "Target stayed paused by another debugger event before this command's breakpoint could hit within 4000ms; 1 hit was skipped, as its worker was terminated while it was captured",
    );
    expect(reported.detail).toBe("pause detail");
  });
});
