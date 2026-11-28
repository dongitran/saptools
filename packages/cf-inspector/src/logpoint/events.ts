import {
  DEFAULT_STREAM_MAX_VALUE_LENGTH,
  limitValueLength,
  textTruncationFields,
} from "../snapshot/values.js";
import type { BreakpointLocation, InspectorIsolate } from "../types.js";

export interface LogpointEvent {
  readonly ts: string;
  readonly at: string;
  readonly value?: string;
  readonly error?: string;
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
  if (typeof decoded.e === "string") {
    const limited = limitValueLength(decoded.e, maxValueLength);
    return {
      ts,
      at,
      error: limited.text,
      ...textTruncationFields(limited),
    };
  }
  return parsePayload(ts, at, typeof decoded.v === "string" ? decoded.v : "", maxValueLength);
}

function parsePayload(
  ts: string,
  at: string,
  payload: string,
  maxValueLength: number,
): LogpointEvent {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed === "string") {
      return buildValueEvent(ts, at, parsed, maxValueLength);
    }
    return buildValueEvent(ts, at, JSON.stringify(parsed), maxValueLength);
  } catch {
    return buildValueEvent(ts, at, payload, maxValueLength, true);
  }
}

function buildValueEvent(
  ts: string,
  at: string,
  value: string,
  maxValueLength: number,
  includeRaw = false,
): LogpointEvent {
  const limited = limitValueLength(value, maxValueLength);
  return {
    ts,
    at,
    value: limited.text,
    ...(includeRaw ? { raw: limited.text } : {}),
    ...textTruncationFields(limited),
  };
}
