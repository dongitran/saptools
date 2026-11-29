import { releaseObjectGroupInBackground } from "../inspector/runtime.js";
import type { InspectorSession } from "../inspector/types.js";
import type {
  CallFrameInfo,
  CapturedExpression,
  ExceptionSnapshot,
  FrameSnapshot,
  PauseEvent,
  SnapshotCaptureResult,
} from "../types.js";

import { evalResultToCaptured, evaluateCapture, nextCaptureObjectGroup } from "./evaluation.js";
import type { EvaluateCaptureOptions } from "./evaluation.js";
import { captureException } from "./exception.js";
import { describeProperty } from "./properties.js";
import type { CapturedScopes } from "./scopes.js";
import { captureScopes, selectScopes } from "./scopes.js";
import { DEFAULT_STACK_DEPTH, walkStack } from "./stack.js";
import {
  DEFAULT_MAX_VALUE_LENGTH,
  DEFAULT_STREAM_MAX_VALUE_LENGTH,
  limitValueLength,
  resolveMaxValueLength,
} from "./values.js";

export interface CaptureSnapshotOptions {
  readonly captures?: readonly string[];
  readonly includeScopes?: boolean;
  readonly maxValueLength?: number;
  readonly stackDepth?: number;
  readonly stackCaptures?: readonly string[];
  readonly throwOnSideEffect?: boolean;
}

/** V8's answer to an evaluation in an isolate whose execution was terminated. */
const TERMINATED_EXECUTION = "Execution was terminated";

/**
 * True when V8 refused captures because the isolate's execution was
 * terminated while it was paused, as `worker.terminate()` does to a worker:
 * the values are lost, and the isolate ends once it is resumed.
 */
export function wasTerminated(
  result: Pick<SnapshotCaptureResult, "captures" | "stack" | "exception">,
): boolean {
  const refused = (capture: { readonly error?: string }): boolean =>
    capture.error?.includes(TERMINATED_EXECUTION) === true;
  return result.captures.some(refused) ||
    (result.stack ?? []).some((frame) => (frame.captures ?? []).some(refused)) ||
    (result.exception !== undefined && refused(result.exception));
}

/**
 * True when a worker's captures were refused because the worker is being
 * terminated. In the main isolate the same answer comes from a `vm` timeout,
 * which ends nothing, so a hit there is kept.
 */
export function workerTerminated(
  session: InspectorSession,
  result: Pick<SnapshotCaptureResult, "captures" | "stack" | "exception">,
): boolean {
  return session.isolate?.kind === "worker" && wasTerminated(result);
}

export async function captureSnapshot(
  session: InspectorSession,
  pause: PauseEvent,
  options: CaptureSnapshotOptions = {},
): Promise<SnapshotCaptureResult> {
  const maxValueLength = resolveMaxValueLength(options.maxValueLength);
  const top = pause.callFrames[0];
  const objectGroup = nextCaptureObjectGroup();
  const evaluatesExpressions = top !== undefined &&
    ((options.captures?.length ?? 0) > 0 || (options.stackCaptures?.length ?? 0) > 0);
  try {
    if (top === undefined) {
      const exception = await captureException(session, pause, maxValueLength);
      return buildResult({ pause, topFrame: undefined, captures: [], stack: [], exception });
    }
    const parts = await capturePausedFrame(session, pause, top, options, { maxValueLength, objectGroup });
    return buildResult({ pause, ...parts });
  } finally {
    if (evaluatesExpressions) {
      // Not awaited: the release is queued ahead of whatever the caller sends
      // next (usually Debugger.resume), so it costs no extra round trip.
      releaseObjectGroupInBackground(session, objectGroup);
    }
  }
}

type PausedFrameParts = Omit<BuildResultInput, "pause">;

interface CaptureRun {
  readonly maxValueLength: number;
  readonly objectGroup: string;
}

interface CapturePhases {
  readonly scopes: () => Promise<CapturedScopes | undefined>;
  readonly captures: () => Promise<readonly CapturedExpression[]>;
  readonly stack: () => Promise<readonly FrameSnapshot[]>;
  readonly exception: () => Promise<ExceptionSnapshot | undefined>;
}

function capturePhases(
  session: InspectorSession,
  pause: PauseEvent,
  top: CallFrameInfo,
  options: CaptureSnapshotOptions,
  run: CaptureRun,
): CapturePhases {
  const { maxValueLength, objectGroup } = run;
  const throwOnSideEffect = options.throwOnSideEffect;
  return {
    scopes: async () =>
      options.includeScopes === true ? await captureScopes(session, top, maxValueLength) : undefined,
    captures: async () => await captureExpressions(session, top.callFrameId, options.captures, {
      maxValueLength,
      throwOnSideEffect,
      objectGroup,
    }),
    stack: async () => await walkStack(session, pause.callFrames, {
      stackDepth: options.stackDepth ?? DEFAULT_STACK_DEPTH,
      stackCaptures: options.stackCaptures ?? [],
      maxValueLength,
      objectGroup,
      ...(throwOnSideEffect === undefined ? {} : { throwOnSideEffect }),
    }),
    exception: async () => await captureException(session, pause, maxValueLength),
  };
}

/**
 * Captures scopes, expressions, the stack walk, and the exception. With the
 * V8 side-effect guard on, these reads are independent, so they run
 * concurrently and the paused target waits for one wave of round trips
 * instead of one per phase. Mutation-capable captures keep their sequential
 * order so each phase observes the previous one deterministically.
 */
async function capturePausedFrame(
  session: InspectorSession,
  pause: PauseEvent,
  top: CallFrameInfo,
  options: CaptureSnapshotOptions,
  run: CaptureRun,
): Promise<PausedFrameParts> {
  const phases = capturePhases(session, pause, top, options, run);
  if (options.throwOnSideEffect === true) {
    const [scopes, captures, stack, exception] = await Promise.all([
      phases.scopes(),
      phases.captures(),
      phases.stack(),
      phases.exception(),
    ]);
    return { topFrame: frameWithScopes(top, scopes), captures, stack, exception };
  }
  const scopes = await phases.scopes();
  const captures = await phases.captures();
  const stack = await phases.stack();
  return { topFrame: frameWithScopes(top, scopes), captures, stack, exception: await phases.exception() };
}

function frameWithScopes(top: CallFrameInfo, scopes: CapturedScopes | undefined): FrameSnapshot {
  const frame: FrameSnapshot = {
    functionName: top.functionName,
    ...(top.url === undefined ? {} : { url: top.url }),
    line: top.lineNumber + 1,
    column: top.columnNumber + 1,
  };
  if (scopes === undefined) {
    return frame;
  }
  return {
    ...frame,
    scopes: scopes.scopes,
    ...(scopes.omittedCount === undefined
      ? {}
      : { truncated: true, omittedCount: scopes.omittedCount }),
  };
}

interface BuildResultInput {
  readonly pause: PauseEvent;
  readonly topFrame: FrameSnapshot | undefined;
  readonly captures: readonly CapturedExpression[];
  readonly stack: readonly FrameSnapshot[];
  readonly exception: ExceptionSnapshot | undefined;
}

function buildResult(input: BuildResultInput): SnapshotCaptureResult {
  const base: SnapshotCaptureResult = {
    reason: input.pause.reason,
    hitBreakpoints: input.pause.hitBreakpoints,
    capturedAt: new Date().toISOString(),
    captures: input.captures,
  };
  const withFrame = input.topFrame === undefined ? base : { ...base, topFrame: input.topFrame };
  const withStack = input.stack.length > 0 ? { ...withFrame, stack: input.stack } : withFrame;
  return input.exception === undefined ? withStack : { ...withStack, exception: input.exception };
}

async function captureExpressions(
  session: InspectorSession,
  callFrameId: string,
  captures: readonly string[] | undefined,
  evaluation: EvaluateCaptureOptions,
): Promise<CapturedExpression[]> {
  if (captures === undefined || captures.length === 0) {
    return [];
  }
  return await Promise.all(
    captures.map(async (expression): Promise<CapturedExpression> =>
      await evaluateCapture(session, callFrameId, expression, evaluation)),
  );
}

export const internalsForTesting = {
  DEFAULT_MAX_VALUE_LENGTH,
  DEFAULT_STREAM_MAX_VALUE_LENGTH,
  limitValueLength,
  resolveMaxValueLength,
  describeProperty,
  selectScopes,
  evalResultToCaptured,
};
