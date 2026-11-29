import type { InspectorSession } from "../inspector/types.js";
import type {
  CallFrameInfo,
  CapturedExpression,
  FrameSnapshot,
} from "../types.js";

import { evaluateCapture } from "./evaluation.js";

export const DEFAULT_STACK_DEPTH = 1;
export const MAX_STACK_DEPTH = 64;

function clampDepth(depth: number, frameCount: number): number {
  if (depth <= 0) {
    return 0;
  }
  return Math.min(depth, frameCount, MAX_STACK_DEPTH);
}

function buildBaseFrame(frame: CallFrameInfo): FrameSnapshot {
  const base: FrameSnapshot = {
    functionName: frame.functionName,
    line: frame.lineNumber + 1,
    column: frame.columnNumber + 1,
  };
  return frame.url === undefined ? base : { ...base, url: frame.url };
}

async function captureFrameExpressions(
  session: InspectorSession,
  frame: CallFrameInfo,
  expressions: readonly string[],
  options: WalkStackOptions,
): Promise<readonly CapturedExpression[]> {
  if (expressions.length === 0) {
    return [];
  }
  return await Promise.all(
    expressions.map((expression) =>
      evaluateCapture(session, frame.callFrameId, expression, {
        maxValueLength: options.maxValueLength,
        throwOnSideEffect: options.throwOnSideEffect,
        ...(options.objectGroup === undefined ? {} : { objectGroup: options.objectGroup }),
      }),
    ),
  );
}

export interface WalkStackOptions {
  readonly stackDepth: number;
  readonly stackCaptures: readonly string[];
  readonly maxValueLength: number;
  readonly throwOnSideEffect?: boolean;
  /** Object group for the remote objects stack captures create; release it when done. */
  readonly objectGroup?: string;
}

export async function walkStack(
  session: InspectorSession,
  callFrames: readonly CallFrameInfo[],
  options: WalkStackOptions,
): Promise<readonly FrameSnapshot[]> {
  // A depth above 1 asks for a stack, also when only one frame is there, as
  // on the first line after an `await`: its stack captures go with it.
  if (options.stackDepth <= 1) {
    return [];
  }
  const depth = clampDepth(options.stackDepth, callFrames.length);
  const slice = callFrames.slice(0, depth);
  return await Promise.all(
    slice.map(async (frame): Promise<FrameSnapshot> => {
      const base = buildBaseFrame(frame);
      if (options.stackCaptures.length === 0) {
        return base;
      }
      const captures = await captureFrameExpressions(session, frame, options.stackCaptures, options);
      return { ...base, captures };
    }),
  );
}
