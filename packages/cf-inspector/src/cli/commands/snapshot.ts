import { performance } from "node:perf_hooks";
import process from "node:process";

import { breakpointConditionSource } from "../../inspector/conditionCode.js";
import {
  BreakpointFanout,
  resume,
  runSetupEvals,
  setBreakpoint,
  validateExpression,
  waitForPause,
} from "../../inspector/index.js";
import type { InspectorSession } from "../../inspector/types.js";
import { parseBreakpointSpec, uniqueBreakpointLocations } from "../../pathMapper.js";
import { captureSnapshot, workerTerminated } from "../../snapshot/capture.js";
import { DEFAULT_MAX_VALUE_LENGTH } from "../../snapshot/values.js";
import { CfInspectorError } from "../../types.js";
import type { BreakpointLocation, RemoteRootSetting, SnapshotResult } from "../../types.js";
import { parseCaptureList } from "../captureParser.js";
import { DEFAULT_BREAKPOINT_TIMEOUT_SEC } from "../commandTypes.js";
import type { SnapshotCommandOptions, Target } from "../commandTypes.js";
import { writeArmedEvent, writeHumanSnapshot, writeJson, writeProgress } from "../output.js";
import { withTerminationSignal } from "../signals.js";
import {
  parsePositiveInt,
  parseSeconds,
  resolveTargetWithCurrentCfTarget,
  startTargetIfWaiting,
  withSessions,
} from "../target.js";
import type { ProgressReporter } from "../target.js";
import {
  enforceNativeConditionMutationPolicy,
  parseRemoteRootOption,
  pauseEndedAt,
  roundDurationMs,
  startedWaitingTarget,
  warnOnCaptureMutationRisk,
  warnOnBoundBreakpointWithoutHit,
  warnOnEndedWorkerHit,
  warnOnMutationRisk,
  warnOnSealedHitCounters,
  warnOnUnboundBreakpoints,
  warnOnUnmatchedPause,
  withPausedDuration,
} from "../warnings.js";
import type { UnboundBreakpointContext } from "../warnings.js";

interface PreparedSnapshotCommand {
  readonly target: Target;
  readonly setupEvals: readonly string[];
  readonly breakpoints: readonly BreakpointLocation[];
  readonly captures: readonly string[];
  readonly remoteRoot: RemoteRootSetting;
  readonly timeoutMs: number;
  readonly maxValueLength: number;
  readonly condition?: string;
  readonly hitCount?: number;
  readonly stackDepth?: number;
  readonly stackCaptures: readonly string[];
  readonly throwOnSideEffect: boolean;
}

export async function handleSnapshot(opts: SnapshotCommandOptions): Promise<void> {
  const target = await resolveTargetWithCurrentCfTarget(opts, { useTimeoutForTunnel: false });
  const prepared = prepareSnapshotCommand(opts, target);
  warnOnCaptureMutationRisk(
    [...prepared.captures, ...prepared.stackCaptures],
    opts.allowMutation === true,
  );
  for (const expression of prepared.setupEvals) {
    warnOnMutationRisk(expression, "snapshot --setup-eval");
  }
  const reportProgress = opts.quiet === true ? undefined : writeProgress;
  const result = await withTerminationSignal(async (signal) =>
    await runSnapshotCommand(prepared, opts, reportProgress, signal));
  if (opts.json) {
    writeJson(result);
  } else {
    writeHumanSnapshot(result);
  }
  reportProgress?.("Snapshot complete.");
}

function prepareSnapshotCommand(opts: SnapshotCommandOptions, target: Target): PreparedSnapshotCommand {
  if (opts.bp.length === 0) {
    throw new CfInspectorError(
      "INVALID_BREAKPOINT",
      "At least one --bp <file:line> is required.",
    );
  }
  const timeoutSec = parseSeconds(opts.timeout, "--timeout") ?? DEFAULT_BREAKPOINT_TIMEOUT_SEC;
  const maxValueLength = parsePositiveInt(opts.maxValueLength, "--max-value-length")
    ?? DEFAULT_MAX_VALUE_LENGTH;
  const condition = opts.condition !== undefined && opts.condition.trim().length > 0
    ? opts.condition.trim()
    : undefined;
  const hitCount = parsePositiveInt(opts.hitCount, "--hit-count");
  const stackDepth = parsePositiveInt(opts.stackDepth, "--stack-depth");
  const setupEvals = parseSetupEvals(opts.setupEval);
  const remoteRoot = parseRemoteRootOption(opts.remoteRoot);
  enforceNativeConditionMutationPolicy(
    condition ?? "",
    opts.allowMutation === true,
    "snapshot --condition",
  );
  return {
    target,
    setupEvals,
    breakpoints: uniqueBreakpointLocations(opts.bp.map((spec) => parseBreakpointSpec(spec)), remoteRoot),
    captures: parseCaptureList(opts.capture),
    remoteRoot,
    timeoutMs: timeoutSec * 1000,
    ...(condition === undefined ? {} : { condition }),
    maxValueLength,
    ...(hitCount === undefined ? {} : { hitCount }),
    ...(stackDepth === undefined ? {} : { stackDepth }),
    stackCaptures: parseCaptureList(opts.stackCaptures),
    throwOnSideEffect: opts.allowMutation !== true,
  };
}

async function runSnapshotCommand(
  command: PreparedSnapshotCommand,
  opts: SnapshotCommandOptions,
  reportProgress?: ProgressReporter,
  signal?: AbortSignal,
): Promise<SnapshotResult> {
  return await withSessions(command.target, async (group): Promise<SnapshotResult> => {
    if (command.setupEvals.length > 0) {
      const setupCount = command.setupEvals.length;
      reportProgress?.(
        `Running ${setupCount.toString()} setup ${setupCount === 1 ? "evaluation" : "evaluations"}...`,
      );
    }
    if (command.condition !== undefined) {
      reportProgress?.("Validating the breakpoint condition...");
    }
    const breakpointCount = command.breakpoints.length;
    reportProgress?.(
      `Setting ${breakpointCount.toString()} ${breakpointCount === 1 ? "breakpoint" : "breakpoints"}...`,
    );
    const fanout = new BreakpointFanout(group, async (session, trackHandle) => {
      await prepareSnapshotSession(session, command, signal);
      const handles = await setCommandBreakpoints(session, command, trackHandle);
      await warnOnSealedHitCounters(session, command.hitCount);
      await startTargetIfWaiting(session, group);
      return { handles };
    });
    let winner: InspectorSession | undefined;
    let preserveWinner = false;
    let skippedHits = 0;
    try {
      const reportArmedSetup = (
        outcomes: Parameters<typeof reportBreakpointOutcomes>[0],
      ): void => {
        if (opts.readyEvent === true && signal?.aborted === true) {
          return;
        }
        if (command.setupEvals.length > 0) {
          reportProgress?.("Setup evaluation complete.");
        }
        if (command.condition !== undefined) {
          reportProgress?.("Breakpoint condition is valid.");
        }
        const setup = reportBreakpointOutcomes(outcomes, {
          endedIsolates: fanout.endedWhileArming + (group.workersEndedWhileAttaching ?? 0),
          workersLeftAlone: group.workersLeftAlone === true,
        }, reportProgress);
        reportProgress?.(
          `Waiting up to ${(command.timeoutMs / 1000).toString()}s for a breakpoint hit...`,
        );
        if (opts.readyEvent === true && signal?.aborted !== true) {
          writeArmedEvent({
            command: "snapshot",
            sessions: setup.sessions,
            resolvedLocations: setup.resolvedLocations,
            timeoutMs: command.timeoutMs,
          });
        }
      };
      if (opts.readyEvent === true) {
        await fanout.ready({
          includeNewSessions: true,
          onReady: reportArmedSetup,
        });
      } else {
        await fanout.ready();
        reportArmedSetup(fanout.availableOutcomes());
      }
      const deadline = performance.now() + command.timeoutMs;
      for (;;) {
        // Whole milliseconds, as the timeout error reports them.
        const remainingMs = Math.ceil(deadline - performance.now());
        if (remainingMs <= 0) {
          throw new CfInspectorError(
            "BREAKPOINT_NOT_HIT",
            `Timed out waiting for a matching pause in any isolate after ${command.timeoutMs.toString()}ms`,
          );
        }
        const hit = await fanout.waitForFirst(remainingMs, {
          unmatchedPausePolicy: opts.failOnUnmatchedPause === true ? "fail" : "wait-for-resume",
          ...(opts.failOnUnmatchedPause === true ? {} : { onUnmatchedPause: warnOnUnmatchedPause }),
        }, signal);
        winner = hit.session;
        const captureCount = command.captures.length;
        reportProgress?.(
          `Breakpoint hit; capturing ${captureCount.toString()} ${captureCount === 1 ? "expression" : "expressions"}...`,
        );
        const result = await captureSnapshotResult(hit.session, hit.pause, command, opts, reportProgress, () => {
          void fanout.disarm();
        });
        if (result !== undefined) {
          preserveWinner = opts.keepPaused === true;
          return { ...result, isolate: hit.session.isolate ?? { kind: "main" } };
        }
        winner = undefined;
        skippedHits += 1;
        if (!group.list().some((session) => session !== hit.session && !session.client.isClosed)) {
          // A pinned worker: nothing is left to wait for.
          throw new CfInspectorError(
            "INSPECTOR_CONNECTION_FAILED",
            "The worker was terminated while its hit was being captured; its values are lost",
          );
        }
      }
    } catch (error: unknown) {
      if (error instanceof CfInspectorError && (
        error.code === "BREAKPOINT_NOT_HIT" || error.code === "UNRELATED_PAUSE_TIMEOUT"
      )) {
        if (skippedHits > 0) {
          throw timeoutAfterSkippedHits(error, command.timeoutMs, skippedHits);
        }
        const outcomes = fanout.availableOutcomes();
        warnOnBoundBreakpointWithoutHit(outcomes.flatMap((outcome) => outcome.setup.handles));
      }
      throw error;
    } finally {
      const cleanup = await fanout.cleanup(2_000, preserveWinner ? winner : undefined);
      reportProgress?.(
        `Breakpoint cleanup: cleared ${cleanup.cleared.toString()} of ${cleanup.attempted.toString()}; resumed ${cleanup.resumed.toString()} paused losing isolates.`,
      );
    }
  }, reportProgress, signal);
}

/**
 * The timeout error of a snapshot that skipped hits. Each wait after a skipped
 * hit only had what was left of `--timeout`, and its error names that; the
 * command reports the whole of it.
 */
function timeoutAfterSkippedHits(error: CfInspectorError, timeoutMs: number, skippedHits: number): CfInspectorError {
  const message = error.message.replace(/\b\d+(?:\.\d+)?ms\b/u, `${timeoutMs.toString()}ms`);
  return new CfInspectorError(error.code, `${message}; ${skippedHitsNote(skippedHits)}`, error.detail);
}

function skippedHitsNote(skippedHits: number): string {
  return skippedHits === 1
    ? "1 hit was skipped, as its worker was terminated while it was captured"
    : `${skippedHits.toString()} hits were skipped, as their workers were terminated while they were captured`;
}

async function prepareSnapshotSession(
  session: InspectorSession,
  command: PreparedSnapshotCommand,
  signal?: AbortSignal,
): Promise<void> {
  if (command.setupEvals.length > 0) {
    await runSetupEvals(session, command.setupEvals, signal);
  }
  if (command.condition !== undefined) {
    await validateExpression(session, breakpointConditionSource(command.condition, command.hitCount));
  }
}

function reportBreakpointOutcomes(
  outcomes: readonly {
    readonly session: InspectorSession;
    readonly setup: { readonly handles: readonly Awaited<ReturnType<typeof setBreakpoint>>[] };
  }[],
  context: Omit<UnboundBreakpointContext, "targetJustStarted">,
  reportProgress?: ProgressReporter,
): BreakpointSetupSummary {
  warnOnUnboundBreakpoints(outcomes.flatMap((outcome) => outcome.setup.handles), {
    ...context,
    targetJustStarted: startedWaitingTarget(outcomes.map((outcome) => outcome.session)),
  });
  const boundSessions = outcomes.filter((outcome) =>
    outcome.setup.handles.some((handle) => handle.resolvedLocations.length > 0)).length;
  const locations = outcomes.reduce((total, outcome) => total + outcome.setup.handles.reduce(
    (sessionTotal, handle) => sessionTotal + handle.resolvedLocations.length,
    0,
  ), 0);
  if (outcomes.length === 1) {
    reportProgress?.(
      `Breakpoint setup complete: ${locations.toString()} resolved ${locations === 1 ? "location" : "locations"}.`,
    );
    return { sessions: outcomes.length, resolvedLocations: locations };
  }
  reportProgress?.(
    `Breakpoint setup complete: sessions=${outcomes.length.toString()} boundSessions=${boundSessions.toString()} resolvedLocations=${locations.toString()}.`,
  );
  return { sessions: outcomes.length, resolvedLocations: locations };
}

interface BreakpointSetupSummary {
  readonly sessions: number;
  readonly resolvedLocations: number;
}

async function captureSnapshotResult(
  session: InspectorSession,
  pause: Awaited<ReturnType<typeof waitForPause>>,
  command: PreparedSnapshotCommand,
  opts: SnapshotCommandOptions,
  reportProgress: ProgressReporter | undefined,
  disarmBeforeResume: () => void,
): Promise<SnapshotResult | undefined> {
  const pausedStartedAt = pause.receivedAtMs ?? performance.now();
  const snapshot = await captureSnapshot(session, pause, {
    captures: command.captures,
    includeScopes: opts.includeScopes === true,
    maxValueLength: command.maxValueLength,
    ...(command.stackDepth === undefined ? {} : { stackDepth: command.stackDepth }),
    stackCaptures: command.stackCaptures,
    throwOnSideEffect: command.throwOnSideEffect,
  });
  if (workerTerminated(session, snapshot)) {
    // A pool's worker terminated while it was paused; it ends once resumed,
    // and the next hit is waited for instead.
    warnOnEndedWorkerHit(session);
    await resumeIfAlive(session);
    return undefined;
  }
  if (opts.keepPaused === true) {
    return withPausedDuration(snapshot, null);
  }
  reportProgress?.("Snapshot captured; resuming the target...");
  // Queue the breakpoint removals ahead of Debugger.resume: V8 handles them in
  // order while still paused, so the location cannot pause the target again.
  const firstAnswer = session.client.nextResponseAt();
  disarmBeforeResume();
  return await resumeAfterSnapshot(session, snapshot, pausedStartedAt, reportProgress, firstAnswer);
}

async function runSnapshotOnSession(
  session: InspectorSession,
  command: PreparedSnapshotCommand,
  opts: SnapshotCommandOptions,
  reportProgress?: ProgressReporter,
): Promise<SnapshotResult> {
  if (command.setupEvals.length > 0) {
    const setupCount = command.setupEvals.length;
    reportProgress?.(`Running ${setupCount.toString()} setup ${setupCount === 1 ? "evaluation" : "evaluations"}...`);
    await runSetupEvals(session, command.setupEvals);
    reportProgress?.("Setup evaluation complete.");
  }

  if (command.condition !== undefined) {
    reportProgress?.("Validating the breakpoint condition...");
    await validateExpression(session, breakpointConditionSource(command.condition, command.hitCount));
    reportProgress?.("Breakpoint condition is valid.");
  }
  const breakpointCount = command.breakpoints.length;
  reportProgress?.(
    `Setting ${breakpointCount.toString()} ${breakpointCount === 1 ? "breakpoint" : "breakpoints"}...`,
  );
  const handles = await setCommandBreakpoints(session, command);
  await warnOnSealedHitCounters(session, command.hitCount);
  const resolvedCount = handles.reduce(
    (total, handle) => total + handle.resolvedLocations.length,
    0,
  );
  reportProgress?.(
    `Breakpoint setup complete: ${resolvedCount.toString()} resolved ${resolvedCount === 1 ? "location" : "locations"}.`,
  );
  warnOnUnboundBreakpoints(handles);
  reportProgress?.(
    `Waiting up to ${(command.timeoutMs / 1000).toString()}s for a breakpoint hit...`,
  );
  if (opts.readyEvent === true) {
    writeArmedEvent({
      command: "snapshot",
      sessions: 1,
      resolvedLocations: resolvedCount,
      timeoutMs: command.timeoutMs,
    });
  }
  const pause = await waitForCommandPause(session, opts, handles, command.timeoutMs);
  const captureCount = command.captures.length;
  reportProgress?.(
    `Breakpoint hit; capturing ${captureCount.toString()} ${captureCount === 1 ? "expression" : "expressions"}...`,
  );
  const pausedStartedAt = pause.receivedAtMs ?? performance.now();
  const snapshot = await captureSnapshot(session, pause, {
    captures: command.captures,
    includeScopes: opts.includeScopes === true,
    maxValueLength: command.maxValueLength,
    ...(command.stackDepth === undefined ? {} : { stackDepth: command.stackDepth }),
    stackCaptures: command.stackCaptures,
    throwOnSideEffect: command.throwOnSideEffect,
  });
  if (opts.keepPaused === true) {
    reportProgress?.("Snapshot captured; leaving the target paused as requested.");
    return withPausedDuration(snapshot, null);
  }
  reportProgress?.("Snapshot captured; resuming the target...");
  return await resumeAfterSnapshot(session, snapshot, pausedStartedAt, reportProgress);
}

async function setCommandBreakpoints(
  session: Parameters<typeof setBreakpoint>[0],
  command: PreparedSnapshotCommand,
  onSet?: (handle: Awaited<ReturnType<typeof setBreakpoint>>) => void,
): Promise<readonly Awaited<ReturnType<typeof setBreakpoint>>[]> {
  return await Promise.all(
    command.breakpoints.map((bp) =>
      setBreakpoint(session, {
        file: bp.file,
        line: bp.line,
        remoteRoot: command.remoteRoot,
        ...(command.condition === undefined ? {} : { condition: command.condition }),
        ...(command.hitCount === undefined ? {} : { hitCount: command.hitCount }),
      }).then((handle) => {
        onSet?.(handle);
        return handle;
      }),
    ),
  );
}

async function waitForCommandPause(
  session: Parameters<typeof waitForPause>[0],
  opts: SnapshotCommandOptions,
  handles: readonly Awaited<ReturnType<typeof setBreakpoint>>[],
  timeoutMs: number,
): ReturnType<typeof waitForPause> {
  let warnedUnmatchedPause = false;
  try {
    return await waitForPause(session, {
      timeoutMs,
      breakpointIds: handles.map((h) => h.breakpointId),
      unmatchedPausePolicy: opts.failOnUnmatchedPause === true ? "fail" : "wait-for-resume",
      onUnmatchedPause: (unmatchedPause) => {
        if (warnedUnmatchedPause || opts.failOnUnmatchedPause === true) {
          return;
        }
        warnedUnmatchedPause = true;
        warnOnUnmatchedPause(unmatchedPause);
      },
    });
  } catch (error: unknown) {
    if (
      error instanceof CfInspectorError &&
      (error.code === "BREAKPOINT_NOT_HIT" || error.code === "UNRELATED_PAUSE_TIMEOUT")
    ) {
      warnOnBoundBreakpointWithoutHit(handles);
    }
    throw error;
  }
}

/** Resumes a worker that is ending anyway; a resume that fails changes nothing. */
async function resumeIfAlive(session: InspectorSession): Promise<void> {
  try {
    await resume(session);
  } catch {
    // Its connection closed already: the worker is gone.
  }
}

async function resumeAfterSnapshot(
  session: Parameters<typeof resume>[0],
  snapshot: Awaited<ReturnType<typeof captureSnapshot>>,
  pausedStartedAt: number,
  reportProgress?: ProgressReporter,
  firstAnswer?: Promise<number | undefined>,
): Promise<SnapshotResult> {
  try {
    await resume(session);
    const pausedEndedAt = await pauseEndedAt(firstAnswer);
    reportProgress?.("Target resumed.");
    return withPausedDuration(snapshot, roundDurationMs(pausedEndedAt - pausedStartedAt));
  } catch {
    process.stderr.write(
      "[cf-inspector] warning: Debugger.resume failed after snapshot; pausedDurationMs is unknown.\n",
    );
    return withPausedDuration(snapshot, null);
  }
}

function parseSetupEvals(raw: unknown): readonly string[] {
  const values: readonly unknown[] = Array.isArray(raw) ? raw : [];
  return values
    .filter((expr): expr is string => typeof expr === "string" && expr.trim().length > 0)
    .map((expr) => expr.trim());
}

export const internalsForTesting = {
  parseSetupEvals,
  prepareSnapshotCommand,
  runSnapshotCommand,
  runSnapshotOnSession,
  timeoutAfterSkippedHits,
};
