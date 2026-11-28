import {
  DEFAULT_STREAM_MAX_VALUE_LENGTH,
  limitValueLength,
  textTruncationFields,
} from "../snapshot/values.js";
import type { LimitedValue, TextTruncationFields } from "../snapshot/values.js";
import type { BreakpointLocation, InspectorIsolate } from "../types.js";

export interface LogpointEvent {
  readonly ts: string;
  readonly at: string;
  /** A string value itself, the JSON text of any other value, or `String(value)`. */
  readonly value?: string;
  /** `typeof` the value, such as `string`, `number`, or `undefined`. */
  readonly type?: string;
  readonly error?: string;
  /** Present, equal to `value`, when the expression returned a string. */
  readonly raw?: string;
  readonly truncated?: true;
  readonly originalLength?: number;
  readonly isolate?: InspectorIsolate;
}

interface LogpointPayload {
  readonly s?: unknown;
  readonly t?: unknown;
  readonly v?: unknown;
  readonly e?: unknown;
  readonly k?: unknown;
  readonly n?: unknown;
}

function decodePayload(payload: unknown): LogpointPayload | undefined {
  if (typeof payload !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(payload);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function eventTimestamp(raw: unknown): string {
  const date = new Date(typeof raw === "number" ? raw : Number.NaN);
  return (Number.isNaN(date.getTime()) ? new Date() : date).toISOString();
}

/**
 * Decodes one `Runtime.bindingCalled` payload written by the logpoint
 * condition. Payloads from other logpoints (another sentinel) are ignored.
 */
export function parseLogEvent(
  payload: unknown,
  sentinel: string,
  location: BreakpointLocation,
  maxValueLength = DEFAULT_STREAM_MAX_VALUE_LENGTH,
): LogpointEvent | undefined {
  const decoded = decodePayload(payload);
  if (decoded?.s !== sentinel) {
    return undefined;
  }
  const ts = eventTimestamp(decoded.t);
  const at = `${location.file}:${location.line.toString()}`;
  // The inspectee sends the full length of a text it cut itself as `n`.
  const cutFrom = typeof decoded.n === "number" ? decoded.n : undefined;
  if (typeof decoded.e === "string") {
    const limited = limitValueLength(decoded.e, maxValueLength);
    return {
      ts,
      at,
      error: limited.text,
      ...truncationOf(limited, cutFrom),
    };
  }
  // The value text is used as sent: `k` says whether it is a string, so a
  // string that looks like JSON (an ID such as "12345678901234567890") is
  // never re-parsed into a number.
  const text = typeof decoded.v === "string" ? decoded.v : "";
  const kind = typeof decoded.k === "string" ? decoded.k : undefined;
  const limited = limitValueLength(text, maxValueLength);
  return {
    ts,
    at,
    value: limited.text,
    ...(kind === undefined ? {} : { type: kind }),
    ...(kind === undefined || kind === "string" ? { raw: limited.text } : {}),
    ...truncationOf(limited, cutFrom),
  };
}

function truncationOf(limited: LimitedValue, cutFrom: number | undefined): TextTruncationFields {
  return cutFrom === undefined
    ? textTruncationFields(limited)
    : { truncated: true, originalLength: cutFrom };
}
