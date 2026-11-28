import { removeBreakpoint, setBreakpoint } from "../inspector/breakpoints.js";
import { clearHitCounters, LOGPOINT_HIT_COUNTERS } from "../inspector/conditionCode.js";
import type { InspectorSession } from "../inspector/types.js";
import {
  DEFAULT_STREAM_MAX_VALUE_LENGTH,
  resolveMaxValueLength,
} from "../snapshot/values.js";
import { CfInspectorError } from "../types.js";
import type { BreakpointHandle, BreakpointLocation, RemoteRootSetting } from "../types.js";

import { buildLogpointCondition, generateSentinel, LOGPOINT_BINDING_NAME } from "./condition.js";
import { parseLogEvent } from "./events.js";
import type { LogpointEvent } from "./events.js";

export type LogpointStopReason =
  | "duration"
  | "signal"
  | "transport-closed"
  | "max-events";

export interface LogpointStreamOptions {
  readonly location: BreakpointLocation;
  readonly expression: string;
  readonly remoteRoot?: RemoteRootSetting;
  readonly durationMs?: number;
  readonly maxEvents?: number;
  readonly hitCount?: number;
  readonly condition?: string;
  readonly maxValueLength?: number;
  readonly signal?: AbortSignal;
  readonly eventGate?: () => boolean;
  readonly onEvent: (event: LogpointEvent) => void;
  readonly onBreakpointSet?: (handle: BreakpointHandle) => void;
}

export interface LogpointStreamResult {
  readonly handle: BreakpointHandle;
  readonly sentinel: string;
  readonly emitted: number;
  readonly stoppedReason: LogpointStopReason;
}

function validateMaxEvents(maxEvents: number | undefined): number | undefined {
  if (maxEvents === undefined) {
    return undefined;
  }
  if (!Number.isInteger(maxEvents) || maxEvents <= 0) {
    throw new CfInspectorError(
      "INVALID_ARGUMENT",
      `maxEvents must be a positive integer, received: ${maxEvents.toString()}`,
    );
  }
  return maxEvents;
}

function validateHitCount(hitCount: number | undefined): number | undefined {
  if (hitCount === undefined) {
    return undefined;
  }
  if (!Number.isInteger(hitCount) || hitCount <= 0) {
    throw new CfInspectorError(
      "INVALID_HIT_COUNT",
      `hitCount must be a positive integer, received: ${hitCount.toString()}`,
    );
  }
  return hitCount;
}

export async function streamLogpoint(
  session: InspectorSession,
  options: LogpointStreamOptions,
): Promise<LogpointStreamResult> {
  const maxEvents = validateMaxEvents(options.maxEvents);
  const hitCount = validateHitCount(options.hitCount);
  const maxValueLength = resolveMaxValueLength(
    options.maxValueLength ?? DEFAULT_STREAM_MAX_VALUE_LENGTH,
  );
  const sentinel = generateSentinel();
  // The inspectee cuts values to the limit itself, so a large value costs no
  // bandwidth and no message can grow without bound.
  const condition = buildLogpointCondition(sentinel, options.expression, {
    ...(options.condition === undefined ? {} : { predicate: options.condition }),
    ...(hitCount === undefined ? {} : { hitCount }),
    maxValueLength,
  });
  let emitted = 0;
  let maxEventsReached = false;
  let stopMaxEvents: (() => void) | undefined;
  const offEvent = session.client.on("Runtime.bindingCalled", (raw) => {
    if (maxEventsReached) {
      return;
    }
    const event = toLogpointEvent(raw, sentinel, options.location, maxValueLength);
    if (event === undefined) {
      return;
    }
    if (options.eventGate?.() === false) {
      return;
    }
    emitted += 1;
    try {
      options.onEvent(event);
    } catch {
      // A throwing onEvent must not stop the stream or skip the max-events
      // check below — that would cause us to overshoot the cap on every throw.
    }
    if (maxEvents !== undefined && emitted >= maxEvents) {
      maxEventsReached = true;
      stopMaxEvents?.();
    }
  });

  let handle: BreakpointHandle;
  try {
    handle = await armLogpoint(session, options, condition);
  } catch (err: unknown) {
    offEvent();
    throw err;
  }
  options.onBreakpointSet?.(handle);

  try {
    const reason = await waitForStop(session, options, (signal) => {
      stopMaxEvents = signal;
      if (maxEventsReached) {
        signal();
      }
    });
    return { handle, sentinel, emitted, stoppedReason: reason };
  } finally {
    offEvent();
    // Sent back to back, so the counter is cleared only after the breakpoint
    // that increments it is gone.
    await Promise.all([
      removeBreakpointBestEffort(session, handle.breakpointId),
      hitCount === undefined
        ? Promise.resolve()
        : clearHitCounters(session, [sentinel], LOGPOINT_HIT_COUNTERS),
    ]);
  }
}

/**
 * Registers the binding and sets the breakpoint in one round trip: V8 handles
 * the two requests in order, so the condition never runs before the binding
 * exists. Adding a binding is idempotent per session, and it stays registered
 * after the stream stops: only logpoint conditions call it, those are removed
 * on stop, and removing the binding could cut off a concurrent stream.
 */
async function armLogpoint(
  session: InspectorSession,
  options: LogpointStreamOptions,
  condition: string,
): Promise<BreakpointHandle> {
  const binding = session.client.send("Runtime.addBinding", { name: LOGPOINT_BINDING_NAME });
  const breakpoint = setBreakpoint(session, {
    file: options.location.file,
    line: options.location.line,
    ...(options.remoteRoot === undefined ? {} : { remoteRoot: options.remoteRoot }),
    condition,
  });
  const [bindingResult, breakpointResult] = await Promise.allSettled([binding, breakpoint]);
  if (bindingResult.status === "rejected") {
    if (breakpointResult.status === "fulfilled") {
      await removeBreakpointBestEffort(session, breakpointResult.value.breakpointId);
    }
    throw bindingResult.reason;
  }
  if (breakpointResult.status === "rejected") {
    throw breakpointResult.reason;
  }
  return breakpointResult.value;
}

interface BindingCalledParams {
  readonly name?: unknown;
  readonly payload?: unknown;
}

function toLogpointEvent(
  raw: unknown,
  sentinel: string,
  location: BreakpointLocation,
  maxValueLength: number,
): LogpointEvent | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const params: BindingCalledParams = raw;
  if (params.name !== LOGPOINT_BINDING_NAME) {
    return undefined;
  }
  return parseLogEvent(params.payload, sentinel, location, maxValueLength);
}

async function removeBreakpointBestEffort(
  session: InspectorSession,
  breakpointId: string,
): Promise<void> {
  try {
    await removeBreakpoint(session, breakpointId);
  } catch {
    // best-effort: tunnel may be gone
  }
}

async function waitForStop(
  session: InspectorSession,
  options: LogpointStreamOptions,
  registerMaxEventsSignal: (signal: () => void) => void,
): Promise<LogpointStopReason> {
  return await new Promise<LogpointStopReason>((resolve) => {
    let settled = false;
    const finish = (reason: LogpointStopReason): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(reason);
    };
    const timer = options.durationMs === undefined
      ? undefined
      : setTimeout(() => {
          finish("duration");
        }, options.durationMs);
    const offClose = session.client.onClose(() => {
      finish("transport-closed");
    });
    const onAbort = (): void => {
      finish("signal");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted === true) {
      finish("signal");
    }
    registerMaxEventsSignal(() => {
      finish("max-events");
    });
    function cleanup(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      offClose();
      options.signal?.removeEventListener("abort", onAbort);
    }
  });
}
