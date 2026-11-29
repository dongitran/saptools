import { performance } from "node:perf_hooks";
import process from "node:process";

import { BREAKPOINT_HIT_COUNTERS } from "../inspector/conditionCode.js";
import type { InspectorSession, InspectorSessionGroup } from "../inspector/types.js";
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
export interface UnboundBreakpointContext {
  /** Workers that ended while they were armed, as on a pool that recycles its workers. */
  readonly endedIsolates?: number;
  /** The command let a target that waited for a debugger run: it had loaded none of its files. */
  readonly targetJustStarted?: boolean;
  /** The session group stopped setting up new workers; see `warnOnWorkerChurn`. */
  readonly workersLeftAlone?: boolean;
}

/**
 * Warns once per location that no isolate bound, and once per location that
 * every isolate bound on another line: V8 moves a breakpoint on a line it
 * cannot pause on to the next one it can, without saying so. Where the
 * isolates that load the file may be gone or not set up, an unbound location
 * is only noted; see `UnboundBreakpointContext`.
 */
export function warnOnUnboundBreakpoints(
  handles: readonly BreakpointHandle[],
  context: UnboundBreakpointContext = {},
): void {
  const endedIsolates = context.endedIsolates ?? 0;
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
    if (context.targetJustStarted === true) {
      // It had loaded none of its files yet; noticeStartedWaitingTarget said so.
      continue;
    }
    if (context.workersLeftAlone === true) {
      process.stderr.write(
        `[cf-inspector] note: breakpoint ${location} did not bind in the isolates attached; ` +
          "workers are no longer set up (see the warning above), so a worker that loads it is not debugged. " +
          "Otherwise check the path or pass --remote-root.\n",
      );
      continue;
    }
    if (endedIsolates > 0) {
      const workers = endedIsolates === 1
        ? "1 worker that ended before it was armed"
        : `${endedIsolates.toString()} workers that ended before they were armed`;
      process.stderr.write(
        `[cf-inspector] note: breakpoint ${location} did not bind in the isolates still attached; ` +
          `${workers} may have loaded it.\n`,
      );
      continue;
    }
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
  /** `group` tells which workers ended or were left alone before they could be armed. */
  public constructor(
    private readonly group: Pick<InspectorSessionGroup, "workersLeftAlone" | "workersEndedWhileAttaching"> = {},
  ) {}

  private readonly expected = new Set<InspectorSession>();
  private readonly settled = new Set<InspectorSession>();
  private readonly handles: BreakpointHandle[] = [];
  private registrationComplete = false;
  private reported = false;
  private ended = 0;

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

  /** Settles a session whose worker ended before it was armed. */
  public settleEnded(session: InspectorSession): void {
    if (this.expected.has(session) && !this.settled.has(session)) {
      this.ended += 1;
    }
    this.settle(session);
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
    warnOnUnboundBreakpoints(this.handles, {
      endedIsolates: this.ended + (this.group.workersEndedWhileAttaching ?? 0),
      targetJustStarted: startedWaitingTarget([...this.expected]),
      workersLeftAlone: this.group.workersLeftAlone === true,
    });
  }
}

/** True when this command let a target that waited for a debugger run. */
export function startedWaitingTarget(sessions: readonly InspectorSession[]): boolean {
  return sessions.some((session) => session.debuggerState.startedFromWait === true);
}

/** Says that the command let a target that waited for a debugger run. */
export function noticeStartedWaitingTarget(): void {
  process.stderr.write(
    "[cf-inspector] notice: the target was waiting for a debugger (node --inspect-brk or --inspect-wait); " +
      "it runs now that this command is armed, and its breakpoints bind as its files load. " +
      "Its workers wait for a debugger as well: each one this command attaches to runs once it is armed, " +
      "and one started while no command is attached waits for the next.\n",
  );
}

/** Says that a worker of a process started to wait for a debugger runs now, as will the others. */
export function noticeStartedWaitingWorker(workerId: string): void {
  process.stderr.write(
    `[cf-inspector] notice: worker ${workerId} waited for a debugger, as the workers of this process do; ` +
      "it runs now that this command is armed, and so do the other workers that wait, without a further notice.\n",
  );
}

/** What a command stores on the global object of an isolate. */
export interface GlobalObjectNeeds {
  /** The logpoint binding, which `Runtime.addBinding` adds. */
  readonly binding?: string;
  /** The global that holds the hit counters. */
  readonly counters?: string;
}

/**
 * Warns when the global object of `session`'s isolate is frozen, sealed, or
 * not extensible, which an app can make it: V8 then reports success for a
 * binding it cannot add, so `log` writes nothing from that isolate, and no hit
 * counter can be stored, so `--hit-count` never fires there.
 */
export async function warnOnSealedGlobal(session: InspectorSession, needs: GlobalObjectNeeds): Promise<void> {
  const checks = [
    needs.binding === undefined ? "false" : `typeof globalThis[${JSON.stringify(needs.binding)}] !== "function"`,
    needs.counters === undefined ? "false" : `!(${JSON.stringify(needs.counters)} in globalThis)`,
  ];
  const answer = await session.client.send<{ readonly result?: { readonly value?: unknown } }>("Runtime.evaluate", {
    expression: `Object.isExtensible(globalThis) ? [false, false] : [${checks.join(", ")}]`,
    returnByValue: true,
    silent: true,
  });
  const value = answer.result?.value;
  const flags: readonly unknown[] = Array.isArray(value) ? value : [];
  const [noBinding, noCounters] = flags;
  const label = session.isolate?.kind === "worker" ? `worker ${session.isolate.workerId}` : "the main isolate";
  const prefix = `[cf-inspector] warning: the global object of ${label} is frozen, sealed, or not extensible, so`;
  if (noBinding === true) {
    process.stderr.write(`${prefix} log cannot add its binding there and writes no event from it; use watch for it.\n`);
  }
  if (noCounters === true) {
    process.stderr.write(`${prefix} --hit-count cannot count its hits, and the breakpoint never fires there.\n`);
  }
}

/** With `--hit-count`, warns when the isolate's global object cannot hold the hit counters. */
export async function warnOnSealedHitCounters(session: InspectorSession, hitCount: number | undefined): Promise<void> {
  if (hitCount === undefined) {
    return;
  }
  await warnOnSealedGlobal(session, { counters: BREAKPOINT_HIT_COUNTERS }).catch(() => {
    // Only a warning: the command goes on, and fails as usual if the connection is gone.
  });
}

/** Says that the target still waits for a debugger, so it has loaded few of its scripts. */
export function warnOnWaitingTarget(sessions: readonly InspectorSession[]): void {
  if (!sessions.some((session) => session.debuggerState.waitingForDebugger === true)) {
    return;
  }
  process.stderr.write(
    "[cf-inspector] notice: the target is waiting for a debugger (node --inspect-brk or --inspect-wait), " +
      "so it has loaded only its first scripts; snapshot, watch, exception, and log let it run once they are armed.\n",
  );
}

/** Says why an evaluation has not answered yet. */
export function noticeSlowEvaluation(): void {
  process.stderr.write(
    "[cf-inspector] notice: still waiting for the answer: the expression may still be running, a promise it " +
      "returned may not have settled, or another debugger may hold the target paused, which then answers once it " +
      "resumes. Ctrl+C stops waiting.\n",
  );
}

/** Says that a hit was skipped because its worker ended while it was captured. */
export function warnOnEndedWorkerHit(session: InspectorSession): void {
  const workerId = session.isolate?.kind === "worker" ? session.isolate.workerId : "?";
  process.stderr.write(
    `[cf-inspector] notice: worker ${workerId} ended while its hit was being captured; the hit was skipped.\n`,
  );
}

/** Says that the session group stopped setting up new workers, and why. */
export function warnOnWorkerChurn(endedWorkers: number, windowMs: number): void {
  process.stderr.write(
    `[cf-inspector] warning: ${endedWorkers.toString()} workers ended right after being set up, all within ` +
      `${Math.round(windowMs / 1000).toString()} s, so workers that start from now on are not debugged: ` +
      "Node can abort a process whose workers end that soon after a debugger sets them up. " +
      "On such an app, use --main-only, or --worker-id for one long-lived worker.\n",
  );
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
      "Either no selected isolate executed the location before the command stopped, or a condition or hit count held every hit back: a condition that throws counts as false, and a hit count cannot count in an isolate whose global object is frozen, sealed, or not extensible. Check request traffic, conditions, and hit counts, and use check-breakpoint to verify the exact line.\n",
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
      `(${reason} at ${formatPauseLocation(pause)}); waiting for it to resume... ` +
      "If no other debugger is attached, a debugger that ended without removing its breakpoints, " +
      "such as a command that was killed or lost its connection, may have left it: Node keeps the " +
      "breakpoints of such a session in worker threads, and that worker stays paused until the app restarts.\n",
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
