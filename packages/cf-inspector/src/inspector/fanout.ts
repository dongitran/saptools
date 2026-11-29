import { performance } from "node:perf_hooks";

import type { BreakpointHandle, PauseEvent } from "../types.js";
import { CfInspectorError } from "../types.js";

import { removeBreakpoint } from "./breakpoints.js";
import { clearHitCounters } from "./conditionCode.js";
import { waitForPause } from "./pause.js";
import { resume } from "./runtime.js";
import type { InspectorSession, InspectorSessionGroup, WaitForPauseOptions } from "./types.js";
import { endedOnItsOwn } from "./workerEnd.js";

const DEFAULT_CLEANUP_TIMEOUT_MS = 2_000;

export interface SessionBreakpointSetup {
  readonly handles: readonly BreakpointHandle[];
}

export interface SessionBreakpointOutcome {
  readonly session: InspectorSession;
  readonly setup: SessionBreakpointSetup;
}

export interface FanoutReadyOptions {
  readonly includeNewSessions?: boolean;
  readonly onReady?: (outcomes: readonly SessionBreakpointOutcome[]) => void;
}

interface SessionRecord {
  readonly session: InspectorSession;
  readonly handles: BreakpointHandle[];
  /** Removal already sent per breakpointId; it settles without rejecting. */
  readonly removals: Map<string, Promise<void>>;
  readonly cleared: Set<string>;
  setup: Promise<void>;
  /** Set once the session's setup succeeded. */
  armed: boolean;
}

export interface IsolatePause {
  readonly session: InspectorSession;
  readonly pause: PauseEvent;
}

export interface FanoutCleanupSummary {
  readonly attempted: number;
  readonly cleared: number;
  readonly resumed: number;
}

export class BreakpointFanout {
  private readonly records = new Map<InspectorSession, SessionRecord>();
  private readonly setupErrors: ((error: unknown) => void)[] = [];
  private readonly detach: () => void;
  private readonly detachRemoved: () => void;
  private readonly detachError: () => void;
  private activeRace: ActivePauseRace | undefined;
  private pauseReasons: readonly string[] = [];
  private pendingSetupError: Error | undefined;
  private preserveReadinessErrors = false;
  private disarmed = false;
  private endedWhileArmingCount = 0;

  /** How many workers ended before their breakpoints were set, as on a pool that recycles its workers. */
  public get endedWhileArming(): number {
    return this.endedWhileArmingCount;
  }

  public constructor(
    group: InspectorSessionGroup,
    setupSession: (
      session: InspectorSession,
      trackHandle: (handle: BreakpointHandle) => void,
    ) => Promise<SessionBreakpointSetup>,
    pauseReasons: readonly string[] = [],
  ) {
    this.pauseReasons = pauseReasons;
    this.detach = group.onSession((session) => {
      if (this.disarmed) {
        // The command is finishing; a worker attaching now must not be armed.
        return;
      }
      const record: SessionRecord = {
        session,
        handles: [],
        removals: new Map(),
        cleared: new Set(),
        setup: Promise.resolve(),
        armed: false,
      };
      this.records.set(session, record);
      record.setup = setupSession(session, (handle) => {
        this.trackHandle(session, handle);
      }).then((result) => {
        record.armed = true;
        for (const handle of result.handles) {
          this.trackHandle(session, handle);
        }
      }, (error: unknown) => {
        // A worker that ended while it was being armed, as a pool recycles
        // its workers, takes only its own session with it. Any other failure
        // is real, such as that of a pinned worker whose connection closed
        // because the target exited.
        if (this.records.get(session) !== record) {
          // Removed by the group already.
          return;
        }
        if (!endedOnItsOwn(session, group)) {
          throw error;
        }
        // Node reports it detached right after; nothing waits for it meanwhile.
        this.endedWhileArmingCount += 1;
        this.records.delete(session);
        this.activeRace?.remove(session);
      });
      const setup = record.setup;
      setup.catch((error: unknown) => {
        for (const reject of this.setupErrors) {
          reject(error);
        }
      });
      this.activeRace?.add(record);
    });
    this.detachRemoved = group.onSessionRemoved((session) => {
      const record = this.records.get(session);
      if (record?.armed === false) {
        this.endedWhileArmingCount += 1;
      }
      this.records.delete(session);
      this.activeRace?.remove(session);
    });
    this.detachError = group.onError((error) => {
      if (this.setupErrors.length === 0 && this.pendingSetupError === undefined) {
        this.pendingSetupError = error;
      }
      for (const reject of this.setupErrors) {
        reject(error);
      }
    });
  }

  public async ready(options: FanoutReadyOptions = {}): Promise<void> {
    if (options.includeNewSessions !== true) {
      const records = [...this.records.values()];
      await Promise.all(records.map((record) => record.setup));
      options.onReady?.(this.outcomesFor(records));
      return;
    }
    this.preserveReadinessErrors = true;
    const pendingError = this.takePendingSetupError();
    if (pendingError !== undefined) {
      throw pendingError;
    }
    let rejectGroupError: (error: unknown) => void = (): void => undefined;
    const groupError = new Promise<never>((_resolve, reject) => {
      rejectGroupError = reject;
    });
    this.setupErrors.push(rejectGroupError);
    try {
      let stableRecords: readonly SessionRecord[] | undefined;
      while (stableRecords === undefined) {
        const records = [...this.records.values()];
        await Promise.race([
          Promise.all(records.map((record) => record.setup)),
          groupError,
        ]);
        const stable = records.length === this.records.size &&
          records.every((record) => this.records.get(record.session) === record);
        if (stable) {
          stableRecords = records;
        }
      }
      // Run the callback before this promise resolves. A session-registration
      // callback cannot interleave between this stable check and the emitted
      // readiness event on JavaScript's single thread.
      options.onReady?.(this.outcomesFor(stableRecords));
    } finally {
      const index = this.setupErrors.indexOf(rejectGroupError);
      if (index >= 0) {
        this.setupErrors.splice(index, 1);
      }
    }
  }

  public trackHandle(session: InspectorSession, handle: BreakpointHandle): void {
    const record = this.records.get(session);
    if (record !== undefined && !record.handles.some((candidate) => candidate.breakpointId === handle.breakpointId)) {
      record.handles.push(handle);
    }
  }

  public availableOutcomes(): readonly SessionBreakpointOutcome[] {
    return this.outcomesFor([...this.records.values()]);
  }

  private outcomesFor(records: readonly SessionRecord[]): readonly SessionBreakpointOutcome[] {
    return records.map((record) => ({
      session: record.session,
      setup: { handles: record.handles },
    }));
  }

  private takePendingSetupError(): Error | undefined {
    const error = this.pendingSetupError;
    this.pendingSetupError = undefined;
    return error;
  }

  public async waitForFirst(
    timeoutMs: number,
    options: Omit<WaitForPauseOptions, "timeoutMs" | "breakpointIds" | "signal"> = {},
    signal?: AbortSignal,
  ): Promise<IsolatePause> {
    if (this.activeRace !== undefined) {
      throw new CfInspectorError("INVALID_ARGUMENT", "A fan-out pause race is already active");
    }
    const race = new ActivePauseRace(timeoutMs, options, signal);
    this.pauseReasons = options.pauseReasons ?? [];
    this.activeRace = race;
    this.setupErrors.push(race.reject);
    if (this.preserveReadinessErrors) {
      const pendingError = this.takePendingSetupError();
      if (pendingError !== undefined) {
        race.reject(pendingError);
      }
    }
    for (const record of this.records.values()) {
      race.add(record);
    }
    try {
      const winner = await race.result;
      await race.stopAndSettle();
      await this.resumePausedLosers(winner.session);
      return winner;
    } finally {
      this.activeRace = undefined;
      const index = this.setupErrors.indexOf(race.reject);
      if (index >= 0) {
        this.setupErrors.splice(index, 1);
      }
      await race.stopAndSettle();
    }
  }

  public async resumePaused(except?: InspectorSession): Promise<number> {
    return await this.resumePausedLosers(except, DEFAULT_CLEANUP_TIMEOUT_MS);
  }

  /**
   * Sends `Debugger.removeBreakpoint` for every tracked breakpoint right away,
   * without waiting. A caller that disarms before resuming the winning isolate
   * gets the removal queued ahead of the resume, so a busy line cannot pause
   * the target again in between. `cleanup` reuses these removals.
   */
  public async disarm(): Promise<void> {
    this.disarmed = true;
    const records = [...this.records.values()];
    for (const record of records) {
      this.startRemovals(record);
    }
    await Promise.all(records.flatMap((record) => [...record.removals.values()]));
  }

  public async cleanup(
    timeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS,
    preservePaused?: InspectorSession,
  ): Promise<FanoutCleanupSummary> {
    this.detach();
    this.detachRemoved();
    this.detachError();
    const deadline = performance.now() + timeoutMs;
    await settleWithin(Promise.allSettled([...this.records.values()].map(async (record) => {
      await record.setup;
    })), remaining(deadline));
    const records = [...this.records.values()];
    const work = records.flatMap((record) => {
      this.startRemovals(record);
      // Sent after this session's removals, so no hit can recreate the counter.
      const counters = clearHitCounters(record.session, hitCountKeys(record.handles));
      return [...record.removals.values(), counters];
    });
    // An isolate already paused is resumed right behind the removals, a round
    // trip sooner. V8 handles both in order, so it cannot stop on a removed
    // breakpoint again. A second pass after the removals have settled resumes
    // an isolate that hit a breakpoint while its removal was still in flight.
    const resuming = this.resumePausedLosers(preservePaused, remaining(deadline));
    await settleWithin(Promise.all(work), remaining(deadline));
    const resumed = await resuming + await this.resumePausedLosers(preservePaused, remaining(deadline));
    const attempted = records.reduce((total, record) => total + record.handles.length, 0);
    const cleared = records.reduce((total, record) => total + record.cleared.size, 0);
    return { attempted, cleared, resumed };
  }

  /** Sends the removals that were not sent yet; each settles without rejecting. */
  private startRemovals(record: SessionRecord): void {
    for (const handle of record.handles) {
      if (record.removals.has(handle.breakpointId)) {
        continue;
      }
      const removal = removeBreakpoint(record.session, handle.breakpointId).then(() => {
        record.cleared.add(handle.breakpointId);
      }).catch(() => {
        // A failed removal shows up in the cleanup summary's cleared count.
      });
      record.removals.set(handle.breakpointId, removal);
    }
  }

  private async resumePausedLosers(
    except?: InspectorSession,
    timeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS,
  ): Promise<number> {
    let resumed = 0;
    await settleWithin(Promise.allSettled([...this.records.keys()].map(async (session) => {
      if (
        session === except ||
        session.debuggerState.paused !== true ||
        session.client.isClosed ||
        !this.ownsCurrentPause(session)
      ) {
        return;
      }
      await resume(session);
      resumed += 1;
    })), timeoutMs);
    return resumed;
  }

  private ownsCurrentPause(session: InspectorSession): boolean {
    const pause = session.debuggerState.currentPause;
    if (pause === undefined) {
      return false;
    }
    if (this.pauseReasons.includes(pause.reason)) {
      return true;
    }
    const record = this.records.get(session);
    const breakpointIds = new Set(record?.handles.map((handle) => handle.breakpointId) ?? []);
    return pause.hitBreakpoints.some((breakpointId) => breakpointIds.has(breakpointId));
  }
}

/**
 * Waits for the first matching pause among the sessions. Pauses that came in
 * while nothing waited, as during the capture of an earlier hit, are all
 * available at once; the one that came first wins, so an isolate set up early
 * that hits often cannot keep the others from ever being served.
 */
class ActivePauseRace {
  private readonly controller = new AbortController();
  private readonly waits = new Set<Promise<void>>();
  private readonly candidates: IsolatePause[] = [];
  private decision: ReturnType<typeof setImmediate> | undefined;
  private settled = false;
  private readonly deadline: number;
  private readonly timeout: ReturnType<typeof setTimeout>;
  private readonly externalSignal: AbortSignal | undefined;
  private readonly onExternalAbort = (): void => {
    this.reject(new CfInspectorError("ABORTED", "Aborted while waiting for an isolate pause"));
    this.controller.abort();
  };
  private readonly resolveResult: (winner: IsolatePause) => void;
  private terminalTimeoutError: CfInspectorError | undefined;
  private readonly removedSessions = new Set<InspectorSession>();
  public readonly reject: (error: unknown) => void;
  public readonly result: Promise<IsolatePause>;

  public constructor(
    timeoutMs: number,
    private readonly options: Omit<WaitForPauseOptions, "timeoutMs" | "breakpointIds" | "signal">,
    signal?: AbortSignal,
  ) {
    this.externalSignal = signal;
    this.deadline = performance.now() + timeoutMs;
    let resolveResult: ((winner: IsolatePause) => void) | undefined;
    let rejectResult: ((error: unknown) => void) | undefined;
    this.result = new Promise<IsolatePause>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    this.resolveResult = (winner): void => {
      if (this.settled) {
        return;
      }
      this.settled = true;
      resolveResult?.(winner);
    };
    this.reject = (error): void => {
      if (this.settled) {
        return;
      }
      this.settled = true;
      rejectResult?.(error);
    };
    this.timeout = setTimeout(() => {
      this.reject(this.terminalTimeoutError ?? new CfInspectorError(
          "BREAKPOINT_NOT_HIT",
          `Timed out waiting for a matching pause in any isolate after ${timeoutMs.toString()}ms`,
        ));
      this.controller.abort();
    }, timeoutMs + 25);
    if (signal !== undefined) {
      if (signal.aborted) {
        this.reject(new CfInspectorError("ABORTED", "Aborted while waiting for an isolate pause"));
      } else {
        signal.addEventListener("abort", this.onExternalAbort, { once: true });
      }
    }
  }

  public add(record: SessionRecord): void {
    if (this.settled) {
      return;
    }
    const wait = this.wait(record).finally(() => {
      this.waits.delete(wait);
    });
    this.waits.add(wait);
  }

  public remove(session: InspectorSession): void {
    this.removedSessions.add(session);
  }

  public async stopAndSettle(): Promise<void> {
    clearTimeout(this.timeout);
    if (this.decision !== undefined) {
      clearImmediate(this.decision);
    }
    this.externalSignal?.removeEventListener("abort", this.onExternalAbort);
    this.controller.abort();
    await Promise.allSettled([...this.waits]);
  }

  private async wait(record: SessionRecord): Promise<void> {
    try {
      await record.setup;
      const remainingMs = Math.max(1, this.deadline - performance.now());
      const pause = await waitForPause(record.session, {
        ...this.options,
        timeoutMs: remainingMs,
        breakpointIds: record.handles.map((handle) => handle.breakpointId),
        signal: this.controller.signal,
      });
      record.session.debuggerState.paused = true;
      this.offer({ session: record.session, pause });
    } catch (error: unknown) {
      if (this.removedSessions.has(record.session)) {
        return;
      }
      if (error instanceof CfInspectorError && error.code === "UNRELATED_PAUSE_TIMEOUT") {
        this.terminalTimeoutError = error;
        return;
      }
      if (isExpectedRaceStop(error)) {
        return;
      }
      this.reject(error);
      this.controller.abort();
    }
  }

  /**
   * Takes a pause as a candidate. The decision waits for the other sessions'
   * waits to return the pauses they already hold, which takes no more than the
   * current turn of the event loop; a losing session stays paused, and the
   * caller resumes it.
   */
  private offer(candidate: IsolatePause): void {
    if (this.settled) {
      return;
    }
    this.candidates.push(candidate);
    this.decision ??= setImmediate(() => {
      this.decision = undefined;
      // An isolate that ended meanwhile, as a pool's worker does, is not served.
      const live = this.candidates.filter((offered) =>
        !this.removedSessions.has(offered.session) && !offered.session.client.isClosed);
      this.candidates.length = 0;
      if (live.length === 0) {
        return;
      }
      this.resolveResult(earliestPause(live));
      this.controller.abort();
    });
  }
}

/** The candidate whose pause came first; the first offered when no time tells them apart. */
function earliestPause(candidates: readonly IsolatePause[]): IsolatePause {
  return candidates.reduce((earliest, candidate) =>
    (candidate.pause.receivedAtMs ?? Number.POSITIVE_INFINITY) < (earliest.pause.receivedAtMs ?? Number.POSITIVE_INFINITY)
      ? candidate
      : earliest);
}

function hitCountKeys(handles: readonly BreakpointHandle[]): readonly string[] {
  return handles.flatMap((handle) => handle.hitCountKey === undefined ? [] : [handle.hitCountKey]);
}

function isExpectedRaceStop(error: unknown): boolean {
  return error instanceof CfInspectorError && (
    error.code === "ABORTED" ||
    error.code === "BREAKPOINT_NOT_HIT" ||
    error.code === "UNRELATED_PAUSE_TIMEOUT"
  );
}

function remaining(deadline: number): number {
  return Math.max(0, deadline - performance.now());
}

async function settleWithin<T>(work: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T | null>([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
