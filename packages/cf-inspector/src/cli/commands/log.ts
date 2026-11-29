import process from "node:process";

import { embedUserCode, LOGPOINT_HIT_COUNTERS } from "../../inspector/conditionCode.js";
import { validateExpression } from "../../inspector/runtime.js";
import type { InspectorSession, InspectorSessionGroup } from "../../inspector/types.js";
import { endedOnItsOwn } from "../../inspector/workerEnd.js";
import { LOGPOINT_BINDING_NAME } from "../../logpoint/condition.js";
import type { LogpointStreamResult } from "../../logpoint/stream.js";
import { streamLogpoint } from "../../logpoint/stream.js";
import { parseBreakpointSpec } from "../../pathMapper.js";
import { DEFAULT_STREAM_MAX_VALUE_LENGTH } from "../../snapshot/values.js";
import { CfInspectorError } from "../../types.js";
import type { BreakpointHandle, RemoteRootSetting } from "../../types.js";
import type { LogCommandOptions, Target } from "../commandTypes.js";
import { writeArmedEvent, writeLogEvent } from "../output.js";
import { isAbortedBy, stoppedByClosedOutput, withTerminationSignal } from "../signals.js";
import {
  parsePositiveInt,
  parseSeconds,
  resolveTargetWithCurrentCfTarget,
  startTargetIfWaiting,
  withSessions,
} from "../target.js";
import {
  InitialArmingWarnings,
  parseRemoteRootOption,
  warnOnBoundBreakpointWithoutHit,
  warnOnMutationRisk,
  warnOnSealedGlobal,
} from "../warnings.js";

export async function handleLog(opts: LogCommandOptions): Promise<void> {
  const target = await resolveTargetWithCurrentCfTarget(opts);
  const outcome = await streamLog(target, prepareLog(opts));
  // Written once the target lock is released and the tunnel is closed, so a
  // command started on the trailer finds the target free.
  writeLogSummary(outcome.stoppedReason, outcome.emitted, opts.json);
  if (outcome.cleanupError !== undefined) {
    throw outcome.cleanupError;
  }
}

type PreparedLog = Omit<LogGroupOptions, "signal">;

function prepareLog(opts: LogCommandOptions): PreparedLog {
  const location = parseBreakpointSpec(opts.at);
  const remoteRoot = parseRemoteRootOption(opts.remoteRoot);
  const durationSec = parseSeconds(opts.duration, "--duration");
  const maxEvents = parsePositiveInt(opts.maxEvents, "--max-events");
  const hitCount = parsePositiveInt(opts.hitCount, "--hit-count");
  const maxValueLength = parsePositiveInt(opts.maxValueLength, "--max-value-length")
    ?? DEFAULT_STREAM_MAX_VALUE_LENGTH;
  const expression = opts.expr.trim();
  if (expression.length === 0) {
    throw new CfInspectorError("INVALID_EXPRESSION", "--expr must not be empty");
  }
  const condition = opts.condition !== undefined && opts.condition.trim().length > 0
    ? opts.condition.trim()
    : undefined;
  warnOnMutationRisk(expression, "log --expr");
  if (condition !== undefined) {
    warnOnMutationRisk(condition, "log --condition");
  }
  return {
    location,
    expression,
    remoteRoot,
    ...(durationSec === undefined ? {} : { durationMs: durationSec * 1000 }),
    ...(maxEvents === undefined ? {} : { maxEvents }),
    ...(hitCount === undefined ? {} : { hitCount }),
    ...(condition === undefined ? {} : { condition }),
    maxValueLength,
    json: opts.json,
    emitReadyEvent: opts.readyEvent === true,
  };
}

interface LogOutcome {
  stoppedReason: LogStopReason;
  emitted: number;
  finished: boolean;
  cleanupError?: Error;
}

async function streamLog(target: Target, prepared: PreparedLog): Promise<LogOutcome> {
  const outcome: LogOutcome = { stoppedReason: "signal", emitted: 0, finished: false };
  await withTerminationSignal(async (signal) => {
    await withSessions(target, async (group) => {
      const result = await runLogGroup(group, { ...prepared, signal });
      outcome.finished = true;
      outcome.stoppedReason = result.stoppedReason;
      outcome.emitted = result.emitted;
    },
    undefined,
    signal,
    // A logpoint never pauses, so neither may anything else on its behalf,
    // such as a `debugger` statement in the application.
    { skipAllPauses: true }).catch((error: unknown) => {
      if (outcome.finished) {
        // The stream ended; only closing it failed. Its trailer comes first.
        outcome.cleanupError = error instanceof Error ? error : new Error(String(error));
        return;
      }
      // A signal while the tunnel or the connection was still being set up.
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

type LogStopReason = LogGroupResult["stoppedReason"] | "output-closed";

interface LogGroupOptions {
  readonly location: ReturnType<typeof parseBreakpointSpec>;
  readonly expression: string;
  readonly remoteRoot: RemoteRootSetting;
  readonly durationMs?: number;
  readonly maxEvents?: number;
  readonly hitCount?: number;
  readonly condition?: string;
  readonly maxValueLength: number;
  readonly json: boolean;
  readonly emitReadyEvent: boolean;
  readonly signal: AbortSignal;
}

interface LogGroupResult {
  readonly emitted: number;
  readonly stoppedReason: "duration" | "signal" | "transport-closed" | "max-events";
}

async function runLogGroup(
  group: InspectorSessionGroup,
  options: LogGroupOptions,
): Promise<LogGroupResult> {
  const controller = new AbortController();
  const tasks = new Set<Promise<LogpointStreamResult>>();
  // Sessions are held only while their logpoint runs: on a pool that
  // recycles its workers, ended workers would otherwise pile up.
  const runningSessions = new Set<InspectorSession>();
  const removedSessions = new Set<InspectorSession>();
  // One handle per location is enough for the warning about a bound location
  // that was never hit; a bound one is kept over an unbound one.
  const handles = new Map<string, BreakpointHandle>();
  const pendingArming = new Set<InspectorSession>();
  const resolvedLocations = new Map<InspectorSession, number>();
  // A file is often loaded by one isolate only, so a location counts as
  // unbound only if no isolate attached at start bound it.
  const unboundWarnings = new InitialArmingWarnings(group);
  let fatalError: unknown;
  let emitted = 0;
  let reason: LogGroupResult["stoppedReason"] = "signal";
  let sessionRegistrationComplete = false;
  let readyEventEmitted = !options.emitReadyEvent;
  let resolveStop: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const finish = (nextReason: LogGroupResult["stoppedReason"]): void => {
    if (controller.signal.aborted) {
      return;
    }
    reason = nextReason;
    controller.abort();
    resolveStop?.();
  };
  const onSignal = (): void => {
    finish("signal");
  };
  options.signal.addEventListener("abort", onSignal, { once: true });
  if (options.signal.aborted) {
    finish("signal");
  }
  const timer = options.durationMs === undefined ? undefined : setTimeout(() => {
    finish("duration");
  }, options.durationMs);
  const detachError = options.emitReadyEvent
    ? group.onError((error) => {
      if (controller.signal.aborted) {
        return;
      }
      fatalError = error;
      finish("transport-closed");
    })
    : (): void => undefined;
  const emitReadyEventIfArmed = (): void => {
    if (
      readyEventEmitted ||
      !sessionRegistrationComplete ||
      pendingArming.size > 0 ||
      resolvedLocations.size === 0 ||
      controller.signal.aborted
    ) {
      return;
    }
    writeArmedEvent({
      command: "log",
      sessions: resolvedLocations.size,
      resolvedLocations: [...resolvedLocations.values()].reduce(
        (total, count) => total + count,
        0,
      ),
      timeoutMs: null,
    });
    readyEventEmitted = true;
  };
  // A worker that ends, as a pool recycles its workers, takes only its own
  // logpoint with it, and readiness no longer waits for it. Any other end is
  // real, such as that of a pinned worker or of the whole connection.
  const isGone = (session: InspectorSession): boolean =>
    removedSessions.has(session) || endedOnItsOwn(session, group);
  const forgetSession = (session: InspectorSession): void => {
    unboundWarnings.settleEnded(session);
    pendingArming.delete(session);
    resolvedLocations.delete(session);
    emitReadyEventIfArmed();
  };
  const keepHandle = (handle: BreakpointHandle): void => {
    const location = `${handle.file}:${handle.line.toString()}`;
    if (!handles.has(location) || handle.resolvedLocations.length > 0) {
      handles.set(location, handle);
    }
  };
  const startSession = (session: InspectorSession): void => {
    if (controller.signal.aborted) {
      return;
    }
    unboundWarnings.expect(session);
    if (!readyEventEmitted) {
      pendingArming.add(session);
    }
    runningSessions.add(session);
    const task = (async (): Promise<LogpointStreamResult> => {
      // Validate the text exactly as it is embedded in the logpoint condition:
      // it must be one expression, or every hit would fail silently.
      await Promise.all([
        validateExpression(session, embedUserCode(options.expression)),
        ...(options.condition === undefined
          ? []
          : [validateExpression(session, embedUserCode(options.condition))]),
      ]);
      return await streamLogpoint(session, {
        location: options.location,
        expression: options.expression,
        remoteRoot: options.remoteRoot,
        ...(options.hitCount === undefined ? {} : { hitCount: options.hitCount }),
        ...(options.condition === undefined ? {} : { condition: options.condition }),
        maxValueLength: options.maxValueLength,
        signal: controller.signal,
        ...(options.emitReadyEvent
          ? { eventGate: (): boolean => readyEventEmitted }
          : {}),
        onEvent: (event) => {
          if (controller.signal.aborted) {
            return;
          }
          emitted += 1;
          writeLogEvent({ ...event, isolate: session.isolate ?? { kind: "main" } }, options.json);
          if (options.maxEvents !== undefined && emitted >= options.maxEvents) {
            finish("max-events");
          }
        },
        onBreakpointSet: (handle) => {
          // Started first, so the unbound warning knows the target had not run yet.
          startTargetIfWaiting(session, group).catch(() => {
            // The connection closed; the stream ends on that.
          });
          warnOnSealedGlobal(session, {
            binding: LOGPOINT_BINDING_NAME,
            ...(options.hitCount === undefined ? {} : { counters: LOGPOINT_HIT_COUNTERS }),
          }).catch(() => {
            // The connection closed; the stream ends on that.
          });
          unboundWarnings.settle(session, handle);
          if (!readyEventEmitted) {
            resolvedLocations.set(session, handle.resolvedLocations.length);
            pendingArming.delete(session);
            emitReadyEventIfArmed();
          }
        },
      });
    })();
    tasks.add(task);
    void task.then(
      (result) => {
        keepHandle(result.handle);
        if (result.stoppedReason === "transport-closed" && !isGone(session)) {
          finish("transport-closed");
        }
      },
      (error: unknown) => {
        if (isGone(session)) {
          forgetSession(session);
          return;
        }
        unboundWarnings.settle(session);
        if (options.emitReadyEvent && fatalError !== undefined) {
          return;
        }
        fatalError = error;
        finish("transport-closed");
      },
    ).finally(() => {
      tasks.delete(task);
      runningSessions.delete(session);
      removedSessions.delete(session);
    });
  };
  const detach = group.onSession(startSession);
  sessionRegistrationComplete = true;
  unboundWarnings.completeRegistration();
  emitReadyEventIfArmed();
  const detachRemoved = group.onSessionRemoved((session) => {
    if (runningSessions.has(session)) {
      removedSessions.add(session);
    }
    forgetSession(session);
  });
  try {
    await stopped;
    await Promise.allSettled([...tasks]);
  } finally {
    detach();
    detachRemoved();
    detachError();
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    options.signal.removeEventListener("abort", onSignal);
  }
  if (emitted === 0 && isZeroHitStop(reason)) {
    warnOnBoundBreakpointWithoutHit([...handles.values()]);
  }
  if (fatalError !== undefined) {
    throw fatalError instanceof Error ? fatalError : new Error("Unknown logpoint fan-out failure");
  }
  return { emitted, stoppedReason: reason };
}

function isZeroHitStop(reason: LogGroupResult["stoppedReason"]): boolean {
  return reason === "duration" || reason === "signal";
}

function writeLogSummary(stoppedReason: string, emitted: number, json: boolean): void {
  if (json) {
    process.stderr.write(`${JSON.stringify({ stopped: stoppedReason, emitted })}\n`);
    return;
  }
  process.stderr.write(
    `Stopped (${stoppedReason}); emitted ${emitted.toString()} log ${emitted === 1 ? "entry" : "entries"}.\n`,
  );
}

export const internalsForTesting = {
  runLogGroup,
};
