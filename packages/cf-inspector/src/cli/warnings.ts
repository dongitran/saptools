import { performance } from "node:perf_hooks";
import process from "node:process";

import type { InspectorSession } from "../inspector/types.js";
import { parseRemoteRoot } from "../pathMapper.js";
import { CfInspectorError } from "../types.js";
import type {
  BreakpointHandle,
  PauseEvent,
  RemoteRootSetting,
  SnapshotCaptureResult,
  SnapshotResult,
} from "../types.js";

import { looksLikeMutation } from "./captureParser.js";

/**
 * Parses `--remote-root`, warning when a `/pattern/flags` value carries flags:
 * V8 matches script URLs case-sensitively and without flags, so they have no
 * effect.
 */
export function parseRemoteRootOption(value: string | undefined): RemoteRootSetting {
  const setting = parseRemoteRoot(value);
  if (setting.kind === "regex" && setting.flags.length > 0) {
    process.stderr.write(
      `[cf-inspector] warning: --remote-root regex flags "${setting.flags}" are ignored; ` +
        "V8 matches script URLs case-sensitively and without flags.\n",
    );
  }
  return setting;
}

export function warnOnCaptureMutationRisk(
  expressions: readonly string[],
  allowMutation: boolean,
): void {
  const riskyCount = expressions.filter(looksLikeMutation).length;
  if (riskyCount === 0) {
    return;
  }
  const suffix = allowMutation
    ? "will run without the V8 side-effect guard because --allow-mutation was passed."
    : "will be checked by the V8 side-effect guard and blocked unless V8 proves them safe; pass --allow-mutation to run them unrestricted.";
  process.stderr.write(
    `[cf-inspector] warning: ${riskyCount.toString()} capture ` +
      `${riskyCount === 1 ? "expression looks" : "expressions look"} mutation-capable and ${suffix}\n`,
  );
}

export function enforceNativeConditionMutationPolicy(
  expression: string,
  allowMutation: boolean,
  context: string,
): void {
  if (!looksLikeMutation(expression)) {
    return;
  }
  if (!allowMutation) {
    throw new CfInspectorError(
      "MUTATION_NOT_ALLOWED",
      `${context} looks mutation-capable. Native breakpoint conditions cannot be protected by V8's side-effect guard; pass --allow-mutation to arm it explicitly.`,
    );
  }
  process.stderr.write(
    `[cf-inspector] warning: ${context} looks mutation-capable and will run as a native breakpoint condition; native conditions cannot be side-effect-gated.\n`,
  );
}

export function warnOnMutationRisk(expression: string, context: string): void {
  if (!looksLikeMutation(expression)) {
    return;
  }
  process.stderr.write(
    `[cf-inspector] warning: ${context} looks mutation-capable and will execute against the live inspectee without a side-effect guard.\n`,
  );
}

/**
 * Warns once per requested location that no handle bound. Pass the handles of
 * every isolate together: a file is often loaded by one isolate only, so a
 * location bound anywhere counts as bound.
 */
/**
 * Warns once per location that no isolate bound, and once per location that
 * every isolate bound on another line: V8 moves a breakpoint on a line it
 * cannot pause on to the next one it can, without saying so.
 */
export function warnOnUnboundBreakpoints(handles: readonly BreakpointHandle[]): void {
  const unbound = new Map<string, BreakpointHandle>();
  const bound = new Set<string>();
  const exact = new Set<string>();
  const movedTo = new Map<string, number>();
  for (const handle of handles) {
    const location = `${handle.file}:${handle.line.toString()}`;
    if (handle.resolvedLocations.length > 0) {
      bound.add(location);
      unbound.delete(location);
      const lines = handle.resolvedLocations.map((resolved) => resolved.lineNumber + 1);
      if (lines.includes(handle.line)) {
        exact.add(location);
      } else if (lines[0] !== undefined && !movedTo.has(location)) {
        movedTo.set(location, lines[0]);
      }
    } else if (!bound.has(location) && !unbound.has(location)) {
      unbound.set(location, handle);
    }
  }
  for (const [location, line] of movedTo) {
    if (!exact.has(location)) {
      process.stderr.write(
        `[cf-inspector] warning: breakpoint ${location} resolved to line ${line.toString()}, ` +
          "because V8 cannot pause on the requested line. Use check-breakpoint to find breakable lines.\n",
      );
    }
  }
  for (const [location, handle] of unbound) {
    const tsHint = handle.file.endsWith(".ts")
      ? " Hint: Source TS breakpoints may not bind. Try inspecting loaded scripts with list-scripts and target the compiled .js file instead."
      : "";
    process.stderr.write(
      `[cf-inspector] warning: breakpoint ${location} ` +
        `did not bind to any loaded script. Check the path or pass --remote-root. ` +
        `Use 'list-scripts' to inspect what V8 currently has loaded.${tsHint}\n`,
    );
  }
}

/**
 * Collects the breakpoint handles of the sessions attached when a command
 * starts and reports unbound locations once, after each of them has armed,
 * failed, or detached. Sessions attached later are not waited for.
 */
export class InitialArmingWarnings {
  private readonly expected = new Set<InspectorSession>();
  private readonly settled = new Set<InspectorSession>();
  private readonly handles: BreakpointHandle[] = [];
  private registrationComplete = false;
  private reported = false;

  public expect(session: InspectorSession): void {
    if (!this.registrationComplete) {
      this.expected.add(session);
    }
  }

  public settle(session: InspectorSession, handle?: BreakpointHandle): void {
    if (!this.expected.has(session) || this.settled.has(session)) {
      return;
    }
    this.settled.add(session);
    if (handle !== undefined) {
      this.handles.push(handle);
    }
    this.reportIfComplete();
  }

  public completeRegistration(): void {
    this.registrationComplete = true;
    this.reportIfComplete();
  }

  private reportIfComplete(): void {
    if (this.reported || !this.registrationComplete || this.settled.size < this.expected.size) {
      return;
    }
    this.reported = true;
    warnOnUnboundBreakpoints(this.handles);
  }
}

export function warnOnImplicitInspectorSelection(
  session: Pick<
    InspectorSession,
    "targetCount" | "targetIndex" | "workerTargets"
  >,
  targetWasExplicit: boolean,
  workerWasExplicit: boolean,
): void {
  const targetCount = session.targetCount ?? 1;
  const targetIndex = session.targetIndex ?? 0;
  if (!targetWasExplicit && targetCount > 1) {
    process.stderr.write(
      `[cf-inspector] notice: attached to inspector target ${targetIndex.toString()} of ` +
        `${targetCount.toString()}; pass --target <index> to pick another.\n`,
    );
  }
  const workerCount = session.workerTargets?.length ?? 0;
  if (!workerWasExplicit && workerCount > 0) {
    process.stderr.write(
      `[cf-inspector] notice: attached to the main isolate; ${workerCount.toString()} Node ` +
        `${workerCount === 1 ? "worker is" : "workers are"} available. ` +
        "This command is single-isolate by nature; use --worker-id <id> to inspect one worker explicitly.\n",
    );
  }
}

export function warnOnBoundBreakpointWithoutHit(handles: readonly BreakpointHandle[]): void {
  const boundCount = handles.reduce((count, handle) => {
    return count + handle.resolvedLocations.length;
  }, 0);
  if (boundCount === 0) {
    return;
  }
  process.stderr.write(
    `[cf-inspector] warning: ${boundCount.toString()} breakpoint ` +
      `${boundCount === 1 ? "location bound" : "locations bound"}, but no hit was observed. ` +
      "Either no selected isolate executed the location before the command stopped, or a condition or hit count held every hit back. Check request traffic, conditions, and hit counts, and use check-breakpoint to verify the exact line.\n",
  );
}

export function roundDurationMs(durationMs: number): number {
  return Math.round(durationMs * 1000) / 1000;
}

/**
 * When the paused target resumed, as close as the client can tell, called
 * right after Debugger.resume is acknowledged: the first answer to the
 * requests queued with the resume if one was observed, otherwise now.
 */
export async function pauseEndedAt(firstAnswer: Promise<number | undefined> | undefined): Promise<number> {
  const now = performance.now();
  const answeredAt = firstAnswer === undefined ? undefined : await firstAnswer;
  return answeredAt === undefined ? now : Math.min(answeredAt, now);
}

export function warnOnUnmatchedPause(pause: PauseEvent): void {
  const reason = pause.reason.length > 0 ? pause.reason : "unknown";
  process.stderr.write(
    `[cf-inspector] warning: target is paused by another debugger event ` +
      `(${reason} at ${formatPauseLocation(pause)}); waiting for it to resume...\n`,
  );
}

export function withPausedDuration(
  snapshot: SnapshotCaptureResult,
  pausedDurationMs: number | null,
): SnapshotResult {
  const base: SnapshotResult = {
    reason: snapshot.reason,
    hitBreakpoints: snapshot.hitBreakpoints,
    capturedAt: snapshot.capturedAt,
    pausedDurationMs,
    captures: snapshot.captures,
  };
  const withFrame = snapshot.topFrame === undefined ? base : { ...base, topFrame: snapshot.topFrame };
  const withStack = snapshot.stack === undefined ? withFrame : { ...withFrame, stack: snapshot.stack };
  return snapshot.exception === undefined ? withStack : { ...withStack, exception: snapshot.exception };
}

function formatPauseLocation(pause: PauseEvent): string {
  const top = pause.callFrames[0];
  if (top === undefined) {
    return "(no call frame)";
  }
  const url = top.url !== undefined && top.url.length > 0 ? top.url : "(unknown)";
  return `${url}:${(top.lineNumber + 1).toString()}:${(top.columnNumber + 1).toString()}`;
}
