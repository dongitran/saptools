import { looksLikeMutation } from "../cli/captureParser.js";
import { evaluateOnFrame, isSideEffectRefusal } from "../inspector/runtime.js";
import type { CdpEvalResult, InspectorSession } from "../inspector/types.js";
import { CfInspectorError } from "../types.js";
import type { CapturedExpression } from "../types.js";

import { withSerializedObjectCapture } from "./objects.js";
import {
  DEFAULT_MAX_VALUE_LENGTH,
  formatPrimitive,
  isPrimitive,
  limitValueLength,
  textTruncationFields,
} from "./values.js";
import type { LimitedValue } from "./values.js";

/**
 * Object group for every remote object a capture creates. Releasing it after
 * the capture keeps a long `watch` from pinning each captured value in the
 * inspectee's heap until the session ends.
 */
export const CAPTURE_OBJECT_GROUP = "cf-inspector-capture";

/**
 * Evaluates one capture expression in a paused frame and renders it,
 * serializing objects to JSON where possible. Previews are not requested
 * because rendering never reads them.
 */
export async function evaluateCapture(
  session: InspectorSession,
  callFrameId: string,
  expression: string,
  maxValueLength: number,
  throwOnSideEffect: boolean | undefined,
): Promise<CapturedExpression> {
  const mutationRisk = throwOnSideEffect === false && looksLikeMutation(expression);
  try {
    const result = await evaluateOnFrame(session, callFrameId, expression, {
      ...(throwOnSideEffect === undefined ? {} : { throwOnSideEffect }),
      objectGroup: CAPTURE_OBJECT_GROUP,
      generatePreview: false,
    });
    if (isSideEffectRefusal(result)) {
      return sideEffectRefusalToCaptured(expression);
    }
    const captured = evalResultToCaptured(expression, result, maxValueLength);
    const serialized = await withSerializedObjectCapture(
      session,
      expression,
      result,
      captured,
      maxValueLength,
    );
    return mutationRisk ? { ...serialized, mutationRisk: true } : serialized;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const limited = limitValueLength(message, maxValueLength);
    const captured: CapturedExpression = {
      expression,
      error: limited.text,
      ...textTruncationFields(limited),
    };
    return mutationRisk ? { ...captured, mutationRisk: true } : captured;
  }
}

export function evalResultToCaptured(
  expression: string,
  result: CdpEvalResult,
  maxValueLength = DEFAULT_MAX_VALUE_LENGTH,
): CapturedExpression {
  if (result.exceptionDetails !== undefined) {
    const limited = readEvalError(result, maxValueLength);
    return {
      expression,
      error: limited.text,
      ...textTruncationFields(limited),
    };
  }
  const inner = result.result;
  if (!inner) {
    return { expression, error: "no result returned" };
  }
  const type = typeof inner.type === "string" ? inner.type : undefined;
  const buildCaptured = (rendered: string): CapturedExpression => {
    const limited = limitValueLength(rendered, maxValueLength);
    const base: CapturedExpression = {
      expression,
      value: limited.text,
      ...textTruncationFields(limited),
    };
    return type === undefined ? base : { ...base, type };
  };

  if (type === "string" && typeof inner.value === "string") {
    return buildCaptured(JSON.stringify(inner.value));
  }
  if ((type === "number" || type === "boolean" || type === "bigint") && isPrimitive(inner.value)) {
    return buildCaptured(formatPrimitive(inner.value));
  }
  if (typeof inner.description === "string") {
    return buildCaptured(inner.description);
  }
  if (isPrimitive(inner.value)) {
    return buildCaptured(formatPrimitive(inner.value));
  }
  return buildCaptured("undefined");
}

export function sideEffectRefusalToCaptured(expression: string): CapturedExpression {
  const error = new CfInspectorError(
    "MUTATION_NOT_ALLOWED",
    `V8 blocked the capture expression "${expression}" because it may have side effects. Pass --allow-mutation to run it explicitly.`,
  );
  return {
    expression,
    error: `${error.code}: ${error.message}`,
    mutationRisk: true,
    blocked: true,
  };
}

function readEvalError(result: CdpEvalResult, maxValueLength: number): LimitedValue {
  const text =
    typeof result.exceptionDetails?.exception?.description === "string"
      ? result.exceptionDetails.exception.description
      : (typeof result.exceptionDetails?.text === "string" ? result.exceptionDetails.text : "evaluation failed");
  return limitValueLength(text, maxValueLength);
}
