import { performance } from "node:perf_hooks";
import process from "node:process";

import { breakpointConditionSource } from "../../inspector/conditionCode.js";
import { startInspectorKeepalive } from "../../inspector/discovery.js";
import {
  BreakpointFanout,
  resume,
  runSetupEvals,
  setBreakpoint,
  validateExpression,
  waitForPause,
} from "../../inspector/index.js";
import type { SessionBreakpointOutcome } from "../../inspector/index.js";
import type { InspectorSession, InspectorSessionGroup } from "../../inspector/types.js";
import { endedOnItsOwn } from "../../inspector/workerEnd.js";
import { parseBreakpointSpec, uniqueBreakpointLocations } from "../../pathMapper.js";
import { captureSnapshot, workerTerminated } from "../../snapshot/capture.js";
import { DEFAULT_STREAM_MAX_VALUE_LENGTH } from "../../snapshot/values.js";
import { CfInspectorError } from "../../types.js";
import type { BreakpointHandle, BreakpointLocation, RemoteRootSetting, WatchEvent } from "../../types.js";
import { parseCaptureList } from "../captureParser.js";
import { DEFAULT_BREAKPOINT_TIMEOUT_SEC } from "../commandTypes.js";
import type { Target, WatchCommandOptions } from "../commandTypes.js";
import { writeArmedEvent, writeJson, writeWatchEvent } from "../output.js";
import { isAbortedBy, stoppedByClosedOutput, withTerminationSignal } from "../signals.js";
import {
  parsePositiveInt,
  parseSeconds,
  resolveTargetWithCurrentCfTarget,
  startTargetIfWaiting,
  withSessions,
} from "../target.js";
import {
  enforceNativeConditionMutationPolicy,
  parseRemoteRootOption,
  startedWaitingTarget,
  warnOnBoundBreakpointWithoutHit,
  warnOnCaptureMutationRisk,
  warnOnEndedWorkerHit,
  warnOnMutationRisk,
  warnOnSealedHitCounters,
  warnOnUnboundBreakpoints,
  warnOnUnmatchedPause,
} from "../warnings.js";

interface PreparedWatchCommand {
  readonly target: Target;
  readonly setupEvals: readonly string[];
  readonly breakpoints: readonly BreakpointLocation[];
  readonly captures: readonly string[];
  readonly remoteRoot: RemoteRootSetting;
  readonly perHitTimeoutMs: number;
  readonly durationMs?: number;
  readonly maxEvents?: number;
  readonly maxValueLength: number;
  readonly condition?: string;
  readonly hitCount?: number;
  readonly stackDepth?: number;
  readonly stackCaptures: readonly string[];
  readonly throwOnSideEffect: boolean;
}

type WatchStopReason = "duration" | "signal" | "max-events" | "transport-closed" | "output-closed";

export async function handleWatch(opts: WatchCommandOptions): Promise<void> {
  const target = await resolveTargetWithCurrentCfTarget(opts, { useTimeoutForTunnel: false });
  const prepared = prepareWatchCommand(opts, target);
  warnOnCaptureMutationRisk(
    [...prepared.captures, ...prepared.stackCaptures],
    opts.allowMutation === true,
  );
  for (const expression of prepared.setupEvals) {
    warnOnMutationRisk(expression, "watch --setup-eval");
  }
  const outcome = await streamWatch(prepared, opts);
  writeWatchSummary(outcome.stoppedReason, outcome.emitted, opts.json);
  if (outcome.cleanupError !== undefined) {
    throw outcome.cleanupError;
  }
}

interface WatchOutcome {
  stoppedReason: WatchStopReason;
  emitted: number;
  finished: boolean;
  cleanupError?: Error;
}

async function streamWatch(prepared: PreparedWatchCommand, opts: WatchCommandOptions): Promise<WatchOutcome> {
  const outcome: WatchOutcome = { stoppedReason: "signal", emitted: 0, finished: false };
  await withTerminationSignal(async (signal) => {
    await withSessions(prepared.target, async (group, port) => {
      const result = await watchWithKeepalive(group, port, prepared, opts, signal);
      outcome.stoppedReason = result.stoppedReason;
      outcome.emitted = result.emitted;
      outcome.finished = true;
    }, undefined, signal).catch((error: unknown) => {
      if (outcome.finished) {
        // The stream ended; only closing it failed. Its trailer comes first.
        outcome.cleanupError = error instanceof Error ? error : new Error(String(error));
        return;
      }
      // A signal while the tunnel or the connection was still being set up:
      // a normal stop, reported with stoppedReason "signal".
      if (!isAbortedBy(signal, error)) {
        throw error;
      }
    });
    if (outcome.stoppedReason === "signal" && stoppedByClosedOutput(signal)) {
      outcome.stoppedReason = "output-closed";
    }
  });
  return outcome;
}

/**
 * Runs the watch loop while it probes the inspector. A failed probe stops the
 * loop, and is reported once the loop has ended.
 */
async function watchWithKeepalive(
  group: InspectorSessionGroup,
  port: number,
  prepared: PreparedWatchCommand,
  opts: WatchCommandOptions,
  signal: AbortSignal,
): Promise<WatchLoopResult> {
  const host = prepared.target.kind === "port" ? prepared.target.host : "127.0.0.1";
  const keepalive = startInspectorKeepalive(host, port);
  const commandAbort = new AbortController();
  const onSignal = (): void => {
    commandAbort.abort();
  };
  signal.addEventListener("abort", onSignal, { once: true });
  if (signal.aborted) {
    // The signal arrived while the lock, tunnel, or connection was set up.
    commandAbort.abort();
  }
  let keepaliveError: unknown;
  void keepalive.failure.catch((error: unknown) => {
    keepaliveError = error;
    commandAbort.abort();
  });
  try {
    const result = await runWatchGroup(group, prepared, opts, commandAbort.signal);
    if (keepaliveError !== undefined) {
      throw keepaliveError instanceof Error ? keepaliveError : new Error("Unknown inspector keepalive failure");
    }
    return result;
  } finally {
    keepalive.cancel();
    signal.removeEventListener("abort", onSignal);
  }
}

async function runWatchGroup(
  group: InspectorSessionGroup,
  command: PreparedWatchCommand,
  opts: WatchCommandOptions,
  signal: AbortSignal,
): Promise<WatchLoopResult> {
  const fanout = new BreakpointFanout(group, async (session, trackHandle) => {
    if (command.setupEvals.length > 0) {
      await runSetupEvals(session, command.setupEvals, signal);
    }
    if (command.condition !== undefined) {
      await validateExpression(session, breakpointConditionSource(command.condition, command.hitCount));
    }
    const handles = await Promise.all(command.breakpoints.map((bp) =>
      setBreakpoint(session, {
        file: bp.file,
        line: bp.line,
        remoteRoot: command.remoteRoot,
        ...(command.condition === undefined ? {} : { condition: command.condition }),
        ...(command.hitCount === undefined ? {} : { hitCount: command.hitCount }),
      }).then((handle) => {
        trackHandle(handle);
        return handle;
      })));
    await warnOnSealedHitCounters(session, command.hitCount);
    await startTargetIfWaiting(session, group);
    return { handles };
  });
  let emitted = 0;
  let stoppedReason: WatchStopReason = "signal";
  const deadline = computeDeadline(command.durationMs);
  const warnOnUnboundAcrossIsolates = (outcomes: readonly SessionBreakpointOutcome[]): void => {
    warnOnUnboundBreakpoints(outcomes.flatMap((outcome) => outcome.setup.handles), {
      endedIsolates: fanout.endedWhileArming + (group.workersEndedWhileAttaching ?? 0),
      targetJustStarted: startedWaitingTarget(outcomes.map((outcome) => outcome.session)),
      workersLeftAlone: group.workersLeftAlone === true,
    });
  };
  try {
    await fanout.ready(opts.readyEvent === true
      ? {
        includeNewSessions: true,
        onReady: (outcomes) => {
          warnOnUnboundAcrossIsolates(outcomes);
          if (
            signal.aborted ||
            remainingForLoop(deadline, command.perHitTimeoutMs) <= 0
          ) {
            return;
          }
          writeArmedEvent({
            command: "watch",
            sessions: outcomes.length,
            resolvedLocations: outcomes.reduce(
              (total, outcome) => total + outcome.setup.handles.reduce(
                (sessionTotal, handle) => sessionTotal + handle.resolvedLocations.length,
                0,
              ),
              0,
            ),
            timeoutMs: command.perHitTimeoutMs,
          });
        },
      }
      : { onReady: warnOnUnboundAcrossIsolates });
    while (!signal.aborted) {
      const remainingMs = remainingForLoop(deadline, command.perHitTimeoutMs);
      if (remainingMs <= 0) {
        stoppedReason = "duration";
        break;
      }
      let hit;
      try {
        hit = await fanout.waitForFirst(remainingMs, {
          unmatchedPausePolicy: "wait-for-resume",
          onUnmatchedPause: warnOnUnmatchedPause,
        }, signal);
      } catch (error: unknown) {
        if (error instanceof CfInspectorError && error.code === "ABORTED") {
          stoppedReason = "signal";
          break;
        }
        if (error instanceof CfInspectorError && (
          error.code === "BREAKPOINT_NOT_HIT" || error.code === "UNRELATED_PAUSE_TIMEOUT"
        )) {
          if (deadline !== undefined && performance.now() >= deadline) {
            stoppedReason = "duration";
            break;
          }
          continue;
        }
        if (isConnectionGone(error, group)) {
          stoppedReason = "transport-closed";
          break;
        }
        throw error;
      }
      const event = await captureWatchEvent(hit.session, command, hit.pause, emitted + 1, opts);
      if (workerTerminated(hit.session, event)) {
        // It ends once resumed; its captures were refused.
        warnOnEndedWorkerHit(hit.session);
        await resumeOrConfirmRunning(hit.session);
        continue;
      }
      if (endedOnItsOwn(hit.session, group)) {
        // Its captures failed part way, and there is nothing left to resume.
        warnOnEndedWorkerHit(hit.session);
        continue;
      }
      emitted += 1;
      writeWatchEvent({ ...event, isolate: hit.session.isolate ?? { kind: "main" } }, opts.json);
      const stopAfterEvent = stopReasonAfterEvent(command, emitted, signal, deadline);
      if (stopAfterEvent !== undefined) {
        // Last event: queue the removals ahead of the resume so the line cannot
        // pause the target again before cleanup runs.
        void fanout.disarm();
      }
      if (!await resumeOrConfirmRunning(hit.session) && !endedOnItsOwn(hit.session, group)) {
        warnOnFailedResume(hit.session);
        stoppedReason = "transport-closed";
        break;
      }
      if (stopAfterEvent !== undefined) {
        stoppedReason = stopAfterEvent;
        break;
      }
    }
    if (signal.aborted) {
      stoppedReason = "signal";
    }
  } finally {
    const cleanup = await fanout.cleanup();
    process.stderr.write(
      `[cf-inspector] breakpoint cleanup: cleared ${cleanup.cleared.toString()} of ${cleanup.attempted.toString()}; resumed ${cleanup.resumed.toString()} paused isolates.\n`,
    );
  }
  if (emitted === 0 && (stoppedReason === "duration" || stoppedReason === "signal")) {
    const outcomes = fanout.availableOutcomes();
    warnOnBoundBreakpointWithoutHit(outcomes.flatMap((outcome) => outcome.setup.handles));
  }
  return { emitted, stoppedReason };
}

function prepareWatchCommand(opts: WatchCommandOptions, target: Target): PreparedWatchCommand {
  if (opts.bp.length === 0) {
    throw new CfInspectorError(
      "INVALID_BREAKPOINT",
      "At least one --bp <file:line> is required.",
    );
  }
  const perHitTimeoutSec = parseSeconds(opts.timeout, "--timeout") ?? DEFAULT_BREAKPOINT_TIMEOUT_SEC;
  const durationSec = parseSeconds(opts.duration, "--duration");
  const maxEvents = parsePositiveInt(opts.maxEvents, "--max-events");
  const maxValueLength = parsePositiveInt(opts.maxValueLength, "--max-value-length")
    ?? DEFAULT_STREAM_MAX_VALUE_LENGTH;
  const hitCount = parsePositiveInt(opts.hitCount, "--hit-count");
  const stackDepth = parsePositiveInt(opts.stackDepth, "--stack-depth");
  const condition = opts.condition !== undefined && opts.condition.trim().length > 0
    ? opts.condition.trim()
    : undefined;
  const setupEvals = parseSetupEvals(opts.setupEval);
  const remoteRoot = parseRemoteRootOption(opts.remoteRoot);
  enforceNativeConditionMutationPolicy(
    condition ?? "",
    opts.allowMutation === true,
    "watch --condition",
  );
  return {
    target,
    setupEvals,
    breakpoints: uniqueBreakpointLocations(opts.bp.map((spec) => parseBreakpointSpec(spec)), remoteRoot),
    captures: parseCaptureList(opts.capture),
    remoteRoot,
    perHitTimeoutMs: perHitTimeoutSec * 1000,
    ...(durationSec === undefined ? {} : { durationMs: durationSec * 1000 }),
    ...(maxEvents === undefined ? {} : { maxEvents }),
    maxValueLength,
    ...(condition === undefined ? {} : { condition }),
    ...(hitCount === undefined ? {} : { hitCount }),
    ...(stackDepth === undefined ? {} : { stackDepth }),
    stackCaptures: parseCaptureList(opts.stackCaptures),
    throwOnSideEffect: opts.allowMutation !== true,
  };
}

interface WatchLoopResult {
  readonly emitted: number;
  readonly stoppedReason: WatchStopReason;
}

async function runWatchLoop(
  session: InspectorSession,
  command: PreparedWatchCommand,
  opts: WatchCommandOptions,
  signal: AbortSignal,
): Promise<WatchLoopResult> {
  if (command.setupEvals.length > 0) {
    await runSetupEvals(session, command.setupEvals);
  }

  if (command.condition !== undefined) {
    await validateExpression(session, breakpointConditionSource(command.condition, command.hitCount));
  }
  const handles = await Promise.all(
    command.breakpoints.map((bp) =>
      setBreakpoint(session, {
        file: bp.file,
        line: bp.line,
        remoteRoot: command.remoteRoot,
        ...(command.condition === undefined ? {} : { condition: command.condition }),
        ...(command.hitCount === undefined ? {} : { hitCount: command.hitCount }),
      }),
    ),
  );
  await warnOnSealedHitCounters(session, command.hitCount);
  warnOnUnboundBreakpoints(handles);
  if (opts.readyEvent === true && !signal.aborted) {
    writeArmedEvent({
      command: "watch",
      sessions: 1,
      resolvedLocations: handles.reduce(
        (total, handle) => total + handle.resolvedLocations.length,
        0,
      ),
      timeoutMs: command.perHitTimeoutMs,
    });
  }

  const deadline = computeDeadline(command.durationMs);
  let emitted = 0;
  const state: { stopped: boolean; reason: WatchStopReason } = { stopped: false, reason: "signal" };

  const setStop = (reason: WatchStopReason): void => {
    if (state.stopped) {
      return;
    }
    state.reason = reason;
    state.stopped = true;
  };

  const transportClosed = waitForTransportClose(session);
  transportClosed.promise.then(() => {
    setStop("transport-closed");
  }).catch(() => {
    /* swallowed: best-effort signal */
  });

  try {
    while (!state.stopped) {
      if (signal.aborted) {
        setStop("signal");
        break;
      }
      const remainingMs = remainingForLoop(deadline, command.perHitTimeoutMs);
      if (remainingMs <= 0) {
        setStop("duration");
        break;
      }
      const pause = await waitForNextWatchPause(session, handles, remainingMs, signal);
      if (pause === "signal") {
        setStop("signal");
        break;
      }
      if (pause === "timeout") {
        if (deadline !== undefined && performance.now() >= deadline) {
          setStop("duration");
          break;
        }
        continue;
      }
      const event = await captureWatchEvent(session, command, pause, emitted + 1, opts);
      if (workerTerminated(session, event)) {
        // The pinned worker ends once resumed, which ends the watch.
        warnOnEndedWorkerHit(session);
        await resumeOrConfirmRunning(session);
        continue;
      }
      emitted += 1;
      writeWatchEvent(event, opts.json);
      if (!await resumeOrConfirmRunning(session)) {
        warnOnFailedResume(session);
        setStop("transport-closed");
        break;
      }
      if (command.maxEvents !== undefined && emitted >= command.maxEvents) {
        setStop("max-events");
        break;
      }
    }
  } finally {
    transportClosed.cancel();
  }

  if (emitted === 0 && (state.reason === "duration" || state.reason === "signal")) {
    warnOnBoundBreakpointWithoutHit(handles);
  }
  return { emitted, stoppedReason: state.reason };
}

/** Why the loop stops right after the event just emitted, if it does. */
function stopReasonAfterEvent(
  command: PreparedWatchCommand,
  emitted: number,
  signal: AbortSignal,
  deadline: number | undefined,
): WatchStopReason | undefined {
  if (command.maxEvents !== undefined && emitted >= command.maxEvents) {
    return "max-events";
  }
  if (signal.aborted) {
    return "signal";
  }
  return remainingForLoop(deadline, command.perHitTimeoutMs) <= 0 ? "duration" : undefined;
}

function computeDeadline(durationMs: number | undefined): number | undefined {
  if (durationMs === undefined) {
    return undefined;
  }
  return performance.now() + durationMs;
}

function remainingForLoop(deadline: number | undefined, perHitTimeoutMs: number): number {
  if (deadline === undefined) {
    return perHitTimeoutMs;
  }
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    return 0;
  }
  return Math.min(remaining, perHitTimeoutMs);
}

interface TransportClosedHandle {
  readonly promise: Promise<void>;
  cancel(): void;
}

function waitForTransportClose(session: InspectorSession): TransportClosedHandle {
  let cancelled = false;
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  const off = session.client.onClose(() => {
    if (!cancelled) {
      resolve?.();
    }
  });
  return {
    promise,
    cancel: (): void => {
      cancelled = true;
      off();
      resolve?.();
    },
  };
}

async function waitForNextWatchPause(
  session: InspectorSession,
  handles: readonly BreakpointHandle[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof waitForPause>> | "signal" | "timeout"> {
  if (signal.aborted) {
    return "signal";
  }
  try {
    return await waitForPause(session, {
      timeoutMs,
      breakpointIds: handles.map((h) => h.breakpointId),
      unmatchedPausePolicy: "wait-for-resume",
      onUnmatchedPause: warnOnUnmatchedPause,
      signal,
    });
  } catch (err: unknown) {
    if (err instanceof CfInspectorError) {
      if (err.code === "ABORTED") {
        return "signal";
      }
      if (err.code === "BREAKPOINT_NOT_HIT") {
        return "timeout";
      }
      if (err.code === "UNRELATED_PAUSE_TIMEOUT") {
        return "timeout";
      }
    }
    throw err;
  }
}

async function captureWatchEvent(
  session: InspectorSession,
  command: PreparedWatchCommand,
  pause: Awaited<ReturnType<typeof waitForPause>>,
  hit: number,
  opts: WatchCommandOptions,
): Promise<WatchEvent> {
  const snapshot = await captureSnapshot(session, pause, {
    captures: command.captures,
    includeScopes: opts.includeScopes === true,
    maxValueLength: command.maxValueLength,
    ...(command.stackDepth === undefined ? {} : { stackDepth: command.stackDepth }),
    stackCaptures: command.stackCaptures,
    throwOnSideEffect: command.throwOnSideEffect,
  });
  const at = formatLocation(command, snapshot.topFrame);
  const base: WatchEvent = {
    ts: new Date().toISOString(),
    at,
    hit,
    reason: snapshot.reason,
    hitBreakpoints: snapshot.hitBreakpoints,
    captures: snapshot.captures,
  };
  const withFrame = snapshot.topFrame === undefined ? base : { ...base, topFrame: snapshot.topFrame };
  const withStack = snapshot.stack === undefined ? withFrame : { ...withFrame, stack: snapshot.stack };
  return snapshot.exception === undefined ? withStack : { ...withStack, exception: snapshot.exception };
}

function formatLocation(
  command: PreparedWatchCommand,
  topFrame: { url?: string; line: number } | undefined,
): string {
  if (topFrame?.url !== undefined) {
    return `${topFrame.url}:${topFrame.line.toString()}`;
  }
  const first = command.breakpoints[0];
  if (first === undefined) {
    return "(unknown)";
  }
  return `${first.file}:${first.line.toString()}`;
}

/**
 * Resumes the isolate. A resume that fails because something else resumed it
 * first, such as the release of every worker when the target exits, still
 * leaves it running: V8 reported `Debugger.resumed` before the failure.
 */
async function resumeOrConfirmRunning(session: InspectorSession): Promise<boolean> {
  try {
    await resume(session);
    return true;
  } catch {
    return !session.client.isClosed && !session.debuggerState.paused;
  }
}

/**
 * True when the whole inspector connection has gone, such as when the target
 * exits; a worker that ends on its own only removes its own session.
 */
function isConnectionGone(error: unknown, group: InspectorSessionGroup): boolean {
  return error instanceof CfInspectorError &&
    error.code === "INSPECTOR_CONNECTION_FAILED" &&
    group.list().every((session) => session.client.isClosed);
}

/**
 * A resume fails on its own only on an open connection; once the connection
 * has closed, such as when the target exits, the trailer's "transport-closed"
 * already says so.
 */
function warnOnFailedResume(session: InspectorSession): void {
  if (!session.client.isClosed) {
    process.stderr.write("[cf-inspector] warning: Debugger.resume failed during watch.\n");
  }
}

function writeWatchSummary(reason: WatchStopReason, emitted: number, json: boolean): void {
  if (json) {
    process.stderr.write(`${JSON.stringify({ stopped: reason, emitted })}\n`);
    return;
  }
  process.stderr.write(
    `Stopped (${reason}); emitted ${emitted.toString()} watch ${emitted === 1 ? "event" : "events"}.\n`,
  );
}

function parseSetupEvals(raw: unknown): readonly string[] {
  const values: readonly unknown[] = Array.isArray(raw) ? raw : [];
  return values
    .filter((expr): expr is string => typeof expr === "string" && expr.trim().length > 0)
    .map((expr) => expr.trim());
}

export const internalsForTesting = {
  formatLocation,
  computeDeadline,
  remainingForLoop,
  parseSetupEvals,
  prepareWatchCommand,
  runWatchGroup,
  runWatchLoop,
  stopReasonAfterEvent,
  writeJson,
};
