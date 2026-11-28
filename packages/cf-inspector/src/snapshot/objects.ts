import type { CdpEvalResult, InspectorSession } from "../inspector/types.js";
import type { CapturedExpression } from "../types.js";

import {
  arrayLengthOf,
  captureProperties,
  countPropertyOmissions,
  MAX_SCOPE_VARIABLES,
  MAX_VARIABLE_DEPTH,
} from "./properties.js";
import {
  limitValueLength,
  markArrayVariable,
  textTruncationFields,
  toStructuredValue,
} from "./values.js";

/**
 * Subtypes whose own properties say little about them: a RegExp has only
 * `lastIndex`. Their description is the better rendering.
 */
const DESCRIPTION_ONLY_SUBTYPES: ReadonlySet<unknown> = new Set(["regexp"]);

function objectIdFromEvalResult(result: CdpEvalResult): string | undefined {
  const inner = result.result;
  if (inner?.type !== "object" || DESCRIPTION_ONLY_SUBTYPES.has(inner.subtype)) {
    return undefined;
  }
  const objectId = inner.objectId;
  if (typeof objectId !== "string" || objectId.length === 0) {
    return undefined;
  }
  return objectId;
}

interface RenderedObjectCapture {
  readonly value: string;
  readonly omittedCount: number;
}

async function renderObjectCapture(
  session: InspectorSession,
  objectId: string,
  evalResult: CdpEvalResult,
  description: string,
): Promise<RenderedObjectCapture | undefined> {
  try {
    const arrayLength = arrayLengthOf(evalResult.result);
    const captured = await captureProperties(
      session,
      objectId,
      MAX_SCOPE_VARIABLES,
      MAX_VARIABLE_DEPTH,
      Number.MAX_SAFE_INTEGER,
      arrayLength,
    );
    // Structured like a nested value, so a top-level array renders as an
    // array instead of an object keyed by index.
    const root = { name: "", value: description, children: captured.variables };
    const structured = captured.variables.length === 0
      ? {}
      : toStructuredValue(arrayLength === undefined ? root : markArrayVariable(root));
    return {
      value: JSON.stringify(structured),
      omittedCount: countPropertyOmissions(captured),
    };
  } catch {
    return undefined;
  }
}

function normalizeRenderedObjectCapture(rendered: string, original: string): string | undefined {
  if (rendered === "{}" && original !== "Object") {
    return undefined;
  }
  return rendered;
}

export async function withSerializedObjectCapture(
  session: InspectorSession,
  expression: string,
  evalResult: CdpEvalResult,
  captured: CapturedExpression,
  maxValueLength: number,
): Promise<CapturedExpression> {
  if (captured.error !== undefined || captured.value === undefined) {
    return captured;
  }
  const objectId = objectIdFromEvalResult(evalResult);
  if (objectId === undefined) {
    return captured;
  }
  const rendered = await renderObjectCapture(session, objectId, evalResult, captured.value);
  if (rendered === undefined) {
    return captured;
  }
  const normalized = normalizeRenderedObjectCapture(rendered.value, captured.value);
  if (normalized === undefined) {
    return captured;
  }
  const limited = limitValueLength(normalized, maxValueLength);
  const base: CapturedExpression = {
    expression,
    value: limited.text,
    ...textTruncationFields(limited),
    ...(captured.type === undefined ? {} : { type: captured.type }),
  };
  return rendered.omittedCount === 0
    ? base
    : { ...base, truncated: true, omittedCount: rendered.omittedCount };
}
