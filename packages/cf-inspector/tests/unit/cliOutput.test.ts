import { afterEach, describe, expect, it, vi } from "vitest";

import {
  writeArmedEvent,
  writeHumanSnapshot,
  writeJson,
  writeLogEvent,
  writeProgress,
  writeWatchEvent,
} from "../../src/cli/output.js";
import {
  enforceNativeConditionMutationPolicy,
  InitialArmingWarnings,
  warnOnBoundBreakpointWithoutHit,
  warnOnCaptureMutationRisk,
  warnOnImplicitInspectorSelection,
  pauseEndedAt,
  warnOnMutationRisk,
  warnOnUnboundBreakpoints,
  warnOnWorkerChurn,
} from "../../src/cli/warnings.js";
import type { InspectorSession } from "../../src/inspector/types.js";
import type { LogpointEvent } from "../../src/logpoint/events.js";
import type { BreakpointHandle, SnapshotResult, WatchEvent } from "../../src/types.js";

const writeSpy = vi.spyOn(process.stdout, "write");
const writeErrorSpy = vi.spyOn(process.stderr, "write");

afterEach(() => {
  writeSpy.mockReset();
  writeErrorSpy.mockReset();
});

function captureStdout(fn: () => void): string {
  let output = "";
  writeSpy.mockImplementation((chunk: string | Uint8Array): boolean => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  fn();
  return output;
}

function captureStderr(fn: () => void): string {
  let output = "";
  writeErrorSpy.mockImplementation((chunk: string | Uint8Array): boolean => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  fn();
  return output;
}

describe("CLI output helpers", () => {
  it("writes prefixed progress to stderr without touching stdout", () => {
    const output = captureStderr(() => {
      writeProgress("Waiting up to 30s for a breakpoint hit...");
    });

    expect(output).toBe("[cf-inspector] Waiting up to 30s for a breakpoint hit...\n");
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("writes a stable versioned breakpoint-armed event as one stderr JSON line", () => {
    const output = captureStderr(() => {
      writeArmedEvent({
        command: "snapshot",
        sessions: 3,
        resolvedLocations: 2,
        timeoutMs: 30_000,
      });
    });

    expect(JSON.parse(output)).toEqual({
      event: "breakpoint-armed",
      schemaVersion: 1,
      command: "snapshot",
      sessions: 3,
      resolvedLocations: 2,
      timeoutMs: 30_000,
    });
    expect(output.endsWith("\n")).toBe(true);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("writes formatted JSON with a trailing newline", () => {
    const output = captureStdout(() => {
      writeJson({ ok: true });
    });

    expect(output).toBe("{\n  \"ok\": true\n}\n");
  });

  it("writes a human snapshot without raw breakpoint identifiers", () => {
    const snapshot: SnapshotResult = {
      reason: "other",
      hitBreakpoints: ["verbose-url-regex-id"],
      capturedAt: "2026-01-01T00:00:00.000Z",
      pausedDurationMs: 12.345,
      topFrame: {
        functionName: "handler",
        url: "file:///app/src/handler.js",
        line: 42,
        column: 3,
        scopes: [
          {
            type: "local",
            variables: [{ name: "id", value: "7", type: "number" }],
          },
        ],
      },
      captures: [{ expression: "id", value: "7", type: "number" }],
    };

    const output = captureStdout(() => {
      writeHumanSnapshot(snapshot);
    });

    expect(output).toContain("Snapshot @ 2026-01-01T00:00:00.000Z");
    expect(output).toContain("paused:  12.3ms");
    expect(output).toContain("handler file:///app/src/handler.js:42:3");
    expect(output).toContain("scope local (1 vars):");
    expect(output).toContain("id = 7");
    expect(output).not.toContain("verbose-url-regex-id");
  });

  it("writes logpoint events as JSON Lines", () => {
    const event: LogpointEvent = {
      ts: "2026-01-01T00:00:00.000Z",
      at: "src/handler.ts:42",
      value: "ok",
    };

    const output = captureStdout(() => {
      writeLogEvent(event, true);
    });

    expect(JSON.parse(output) as LogpointEvent).toEqual(event);
    expect(output.endsWith("\n")).toBe(true);
  });

  it("writes human logpoint errors", () => {
    const output = captureStdout(() => {
      writeLogEvent({
        ts: "2026-01-01T00:00:00.000Z",
        at: "src/handler.ts:42",
        error: "missing value",
      }, false);
    });

    expect(output).toBe("[2026-01-01T00:00:00.000Z] src/handler.ts:42 !err missing value\n");
  });

  it("writes watch events as JSON Lines", () => {
    const event: WatchEvent = {
      ts: "2026-01-01T00:00:00.000Z",
      at: "file:///app/src/handler.js:42",
      hit: 3,
      reason: "other",
      hitBreakpoints: ["bp-1"],
      captures: [{ expression: "user.id", value: "7", type: "number" }],
    };
    const output = captureStdout(() => {
      writeWatchEvent(event, true);
    });
    expect(JSON.parse(output) as WatchEvent).toEqual(event);
    expect(output.endsWith("\n")).toBe(true);
  });

  it("writes human watch events with hit count and captures", () => {
    const event: WatchEvent = {
      ts: "2026-01-01T00:00:00.000Z",
      at: "file:///app/src/handler.js:42",
      hit: 2,
      reason: "other",
      hitBreakpoints: ["bp-1"],
      captures: [
        { expression: "user.id", value: "7" },
        { expression: "throwy", error: "ReferenceError" },
      ],
    };
    const output = captureStdout(() => {
      writeWatchEvent(event, false);
    });
    expect(output).toContain("hit#2");
    expect(output).toContain("user.id = 7");
    expect(output).toContain("throwy = ReferenceError");
  });

  it("uses field-local exception metadata in human watch output", () => {
    const event: WatchEvent = {
      ts: "2026-01-01T00:00:00.000Z",
      at: "file:///app/src/handler.js:42",
      hit: 1,
      reason: "exception",
      hitBreakpoints: [],
      exception: {
        value: '{"large":"partial',
        description: "Error: short",
        truncated: true,
        originalLength: 50_000,
        valueOriginalLength: 50_000,
      },
      captures: [],
    };
    const output = captureStdout(() => {
      writeWatchEvent(event, false);
    });
    expect(output).toContain("exception: Error: short");
    expect(output).not.toContain("50000");
    expect(output).not.toContain("Error: short…");
  });

  it("renders the exception block in human snapshot output", () => {
    const snapshot: SnapshotResult = {
      reason: "exception",
      hitBreakpoints: [],
      capturedAt: "2026-01-01T00:00:00.000Z",
      pausedDurationMs: 5,
      exception: { value: "boom", description: "Error: boom" },
      topFrame: {
        functionName: "throwAt",
        url: "file:///app/src/handler.js",
        line: 7,
        column: 1,
      },
      captures: [],
    };
    const output = captureStdout(() => {
      writeHumanSnapshot(snapshot);
    });
    expect(output).toContain("exception: Error: boom");
  });

  it("does not label a short exception description with hidden value truncation", () => {
    const snapshot: SnapshotResult = {
      reason: "exception",
      hitBreakpoints: [],
      capturedAt: "2026-01-01T00:00:00.000Z",
      pausedDurationMs: 5,
      exception: {
        value: '{"large":"partial',
        description: "Error: short",
        truncated: true,
        originalLength: 50_000,
        valueOriginalLength: 50_000,
      },
      captures: [],
    };
    const output = captureStdout(() => {
      writeHumanSnapshot(snapshot);
    });
    expect(output).toContain("exception: Error: short");
    expect(output).not.toContain("50000");
    expect(output).not.toContain("Error: short…");
  });

  it("renders the stack section in human snapshot output", () => {
    const snapshot: SnapshotResult = {
      reason: "other",
      hitBreakpoints: [],
      capturedAt: "2026-01-01T00:00:00.000Z",
      pausedDurationMs: 1,
      topFrame: {
        functionName: "deepest",
        url: "file:///app/a.js",
        line: 3,
        column: 1,
      },
      stack: [
        {
          functionName: "deepest",
          url: "file:///app/a.js",
          line: 3,
          column: 1,
          captures: [{ expression: "x", value: "1" }],
        },
        {
          functionName: "outer",
          url: "file:///app/a.js",
          line: 9,
          column: 1,
        },
      ],
      captures: [],
    };
    const output = captureStdout(() => {
      writeHumanSnapshot(snapshot);
    });
    expect(output).toContain("stack:");
    expect(output).toContain("deepest");
    expect(output).toContain("outer");
    expect(output).toContain("x = 1");
  });
});

describe("mutation warnings", () => {
  it("explains that suspicious captures are guarded before they run", () => {
    const output = captureStderr(() => {
      warnOnCaptureMutationRisk(["items.push(1)"], false);
    });
    expect(output).toContain("V8 side-effect guard");
    expect(output).toContain("--allow-mutation");
  });

  it("warns when explicit opt-in lets suspicious captures run", () => {
    const output = captureStderr(() => {
      warnOnCaptureMutationRisk(["state.value = 1"], true);
    });
    expect(output).toContain("will run without the V8 side-effect guard");
  });

  it("rejects mutation-shaped native conditions without opt-in", () => {
    expect(() => {
      enforceNativeConditionMutationPolicy("items.push(1)", false, "--condition");
    }).toThrow(expect.objectContaining({ code: "MUTATION_NOT_ALLOWED" }));
  });

  it("warns that allowed native conditions cannot be side-effect-gated", () => {
    const output = captureStderr(() => {
      enforceNativeConditionMutationPolicy("state.value = 1", true, "--condition");
    });
    expect(output).toContain("native breakpoint condition");
    expect(output).toContain("cannot be side-effect-gated");
  });

  it("warns for unrestricted mutation-capable eval and log expressions", () => {
    const output = captureStderr(() => {
      warnOnMutationRisk("items.push(1)", "log --expr");
      warnOnMutationRisk("globalThis.ready = true", "eval --expr");
    });
    expect(output).toContain("log --expr");
    expect(output).toContain("eval --expr");
    expect(output).toContain("live inspectee");
  });
});

describe("initial arming warnings", () => {
  const sessionA = { target: { id: "a" }, debuggerState: {} } as unknown as InspectorSession;
  const sessionB = { target: { id: "b" }, debuggerState: {} } as unknown as InspectorSession;
  const late = { target: { id: "late" }, debuggerState: {} } as unknown as InspectorSession;
  const unbound: BreakpointHandle = {
    breakpointId: "bp-a",
    file: "src/worker.js",
    line: 4,
    urlRegex: "worker",
    resolvedLocations: [],
  };
  const bound: BreakpointHandle = { ...unbound, breakpointId: "bp-b", resolvedLocations: [{ scriptId: "s", lineNumber: 3 }] };

  it("reports only after every session attached at start has armed", () => {
    const outputs: string[] = [];
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings();
      warnings.expect(sessionA);
      warnings.expect(sessionB);
      warnings.completeRegistration();
      warnings.settle(sessionA, unbound);
      outputs.push(writeErrorSpy.mock.calls.flat().join(""));
      warnings.settle(sessionB, { ...unbound, breakpointId: "bp-b" });
    });
    expect(outputs[0]).toBe("");
    expect(output.match(/src\/worker\.js:4 did not bind/g)).toHaveLength(1);
  });

  it("stays silent when the last initial session binds the location", () => {
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings();
      warnings.expect(sessionA);
      warnings.expect(sessionB);
      warnings.completeRegistration();
      warnings.settle(sessionA, unbound);
      warnings.settle(sessionB, bound);
    });
    expect(output).toBe("");
  });

  it("warns once when no initial session bound the location, ignoring later sessions", () => {
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings();
      warnings.expect(sessionA);
      warnings.expect(sessionB);
      warnings.completeRegistration();
      warnings.expect(late);
      warnings.settle(sessionA, unbound);
      warnings.settle(sessionB);
      warnings.settle(late, unbound);
      warnings.settle(sessionA, unbound);
    });
    expect(output.match(/did not bind/g)).toHaveLength(1);
  });

  it("only notes an unbound location when an initial worker ended before it was armed", () => {
    // On a pool that recycles its workers, the isolates that loaded the file
    // may all have ended, leaving only isolates that never load it.
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings();
      warnings.expect(sessionA);
      warnings.expect(sessionB);
      warnings.completeRegistration();
      warnings.settle(sessionA, unbound);
      warnings.settleEnded(sessionB);
    });
    expect(output).not.toContain("Check the path");
    expect(output).toContain("did not bind in the isolates still attached");
    expect(output).toContain("1 worker that ended before it was armed may have loaded it.");
    expect(output).not.toContain("armed too");
  });

  it("does not report before session registration is complete", () => {
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings();
      warnings.expect(sessionA);
      warnings.settle(sessionA, unbound);
    });
    expect(output).toBe("");
  });

  it("notes an unbound location once the session group leaves new workers alone", () => {
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings({ workersLeftAlone: true });
      warnings.expect(sessionA);
      warnings.completeRegistration();
      warnings.settle(sessionA, unbound);
    });
    expect(output).toContain("workers are no longer set up");
  });

  it("counts the workers that ended while the session group was still setting them up", () => {
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings({ workersEndedWhileAttaching: 3 });
      warnings.expect(sessionA);
      warnings.completeRegistration();
      warnings.settle(sessionA, unbound);
    });
    expect(output).toContain("3 workers that ended before they were armed may have loaded it.");
    expect(output).not.toContain("Check the path");
  });

  it("stays silent about an unbound location in a target this command let run", () => {
    // A target that waited for a debugger had loaded none of its files yet.
    const started = { target: { id: "main" }, debuggerState: { startedFromWait: true } } as unknown as InspectorSession;
    const output = captureStderr(() => {
      const warnings = new InitialArmingWarnings();
      warnings.expect(started);
      warnings.completeRegistration();
      warnings.settle(started, unbound);
    });
    expect(output).toBe("");
  });
});

describe("pause end estimate", () => {
  it("uses the first answer to the requests queued with the resume", async () => {
    const answeredAt = performance.now() - 40;
    await expect(pauseEndedAt(Promise.resolve(answeredAt))).resolves.toBe(answeredAt);
  });

  it("falls back to now without a usable first answer", async () => {
    const before = performance.now();
    expect(await pauseEndedAt(undefined)).toBeGreaterThanOrEqual(before);
    expect(await pauseEndedAt(Promise.resolve(undefined))).toBeGreaterThanOrEqual(before);
  });

  it("never reports a first answer that came after the resume acknowledgement", async () => {
    const before = performance.now();
    const ended = await pauseEndedAt(Promise.resolve(before + 60_000));
    expect(ended).toBeLessThan(before + 60_000);
  });
});

describe("worker diagnostics", () => {
  it("makes implicit raw-target and main-isolate selection visible", () => {
    const output = captureStderr(() => {
      warnOnImplicitInspectorSelection({
        targetCount: 3,
        targetIndex: 0,
        workerTargets: [{
          sessionId: "session-1",
          workerId: "1",
          type: "worker",
          title: "[worker 1]",
          url: "file:///app/worker.mjs",
        }],
      }, false, false);
    });
    expect(output).toContain("target 0 of 3");
    expect(output).toContain("--target <index>");
    expect(output).toContain("main isolate");
    expect(output).toContain("--worker-id <id>");
  });

  it("says why workers that start after fast worker churn are not debugged", () => {
    const output = captureStderr(() => {
      warnOnWorkerChurn(10, 10_000);
    });
    expect(output).toContain("10 workers ended right after being set up, all within 10 s");
    expect(output).toContain("not debugged");
    expect(output).toContain("--main-only");
  });

  it("does not warn when raw-target and worker selectors are explicit", () => {
    const output = captureStderr(() => {
      warnOnImplicitInspectorSelection({
        targetCount: 3,
        targetIndex: 2,
        workerTargets: [{
          sessionId: "session-1",
          workerId: "1",
          type: "worker",
          title: "[worker 1]",
          url: "file:///app/worker.mjs",
        }],
      }, true, true);
    });
    expect(output).toBe("");
  });

  it("warns when a bound breakpoint never fires", () => {
    const output = captureStderr(() => {
      warnOnBoundBreakpointWithoutHit([{
        breakpointId: "bp-1",
        file: "src/worker.js",
        line: 7,
        urlRegex: "worker",
        resolvedLocations: [{ scriptId: "script-1", lineNumber: 6 }],
      }]);
    });
    expect(output).toContain("no hit was observed");
    expect(output).toContain("no selected isolate executed the location");
    expect(output).toContain("a condition or hit count held every hit back");
    expect(output).toContain("check-breakpoint");
  });

  it("does not emit the worker hint for an unbound breakpoint", () => {
    const output = captureStderr(() => {
      warnOnBoundBreakpointWithoutHit([{
        breakpointId: "bp-1",
        file: "src/missing.js",
        line: 7,
        urlRegex: "missing",
        resolvedLocations: [],
      }]);
    });
    expect(output).toBe("");
  });

  it("treats a location bound by a later isolate as bound, the usual worker-only case", () => {
    const output = captureStderr(() => {
      warnOnUnboundBreakpoints([
        { breakpointId: "main-1", file: "src/worker.js", line: 8, urlRegex: "worker", resolvedLocations: [] },
        { breakpointId: "worker-1", file: "src/worker.js", line: 8, urlRegex: "worker", resolvedLocations: [{ scriptId: "s-2", lineNumber: 7 }] },
        { breakpointId: "worker-2", file: "src/worker.js", line: 8, urlRegex: "worker", resolvedLocations: [] },
      ]);
    });
    expect(output).toBe("");
  });

  it("treats a location bound by any isolate as bound across the whole fan-out", () => {
    const output = captureStderr(() => {
      warnOnUnboundBreakpoints([
        { breakpointId: "main-1", file: "src/app.js", line: 3, urlRegex: "app", resolvedLocations: [{ scriptId: "s-1", lineNumber: 2 }] },
        { breakpointId: "worker-1", file: "src/app.js", line: 3, urlRegex: "app", resolvedLocations: [] },
        { breakpointId: "worker-2", file: "src/app.js", line: 3, urlRegex: "app", resolvedLocations: [] },
      ]);
    });
    expect(output).toBe("");
  });

  it("warns once per location that no isolate bound", () => {
    const output = captureStderr(() => {
      warnOnUnboundBreakpoints([
        { breakpointId: "main-1", file: "src/missing.ts", line: 9, urlRegex: "missing", resolvedLocations: [] },
        { breakpointId: "worker-1", file: "src/missing.ts", line: 9, urlRegex: "missing", resolvedLocations: [] },
        { breakpointId: "main-2", file: "src/other.js", line: 4, urlRegex: "other", resolvedLocations: [] },
      ]);
    });
    expect(output.match(/src\/missing\.ts:9 did not bind/g)).toHaveLength(1);
    expect(output.match(/src\/other\.js:4 did not bind/g)).toHaveLength(1);
    expect(output).toContain("target the compiled .js file");
  });

  it("warns once when V8 moved a breakpoint to another line in every isolate", () => {
    const output = captureStderr(() => {
      warnOnUnboundBreakpoints([
        { breakpointId: "main-1", file: "src/router.js", line: 140, urlRegex: "router", resolvedLocations: [{ scriptId: "s-1", lineNumber: 140 }] },
        { breakpointId: "worker-1", file: "src/router.js", line: 140, urlRegex: "router", resolvedLocations: [{ scriptId: "s-2", lineNumber: 140 }] },
      ]);
    });
    expect(output.match(/src\/router\.js:140 resolved to line 141/g)).toHaveLength(1);
  });

  it("notes, rather than blaming the path, that new workers are no longer set up", () => {
    const output = captureStderr(() => {
      warnOnUnboundBreakpoints([
        { breakpointId: "main-1", file: "src/worker.js", line: 8, urlRegex: "worker", resolvedLocations: [] },
      ], { workersLeftAlone: true });
    });
    expect(output).toContain("note: breakpoint src/worker.js:8 did not bind in the isolates attached");
    expect(output).toContain("workers are no longer set up");
    expect(output).not.toContain("did not bind to any loaded script");
  });

  it("does not warn about a move when any isolate bound the exact line", () => {
    const output = captureStderr(() => {
      warnOnUnboundBreakpoints([
        { breakpointId: "main-1", file: "src/router.js", line: 140, urlRegex: "router", resolvedLocations: [{ scriptId: "s-1", lineNumber: 140 }] },
        { breakpointId: "worker-1", file: "src/router.js", line: 140, urlRegex: "router", resolvedLocations: [{ scriptId: "s-2", lineNumber: 139 }] },
      ]);
    });
    expect(output).toBe("");
  });
});
