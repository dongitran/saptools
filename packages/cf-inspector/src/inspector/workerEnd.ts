import { performance } from "node:perf_hooks";

import type { InspectorSession, InspectorSessionGroup } from "./types.js";

/** How many early worker ends within `WORKER_CHURN_WINDOW_MS` leave new workers alone. */
export const WORKER_CHURN_LIMIT = 10;
export const WORKER_CHURN_WINDOW_MS = 10_000;
/**
 * A worker that ends while it is being set up, or within this long after its
 * setup began, ends early. Workers that a pool keeps for a third of a second
 * or longer never aborted a process; ones living 5 to 120 ms did.
 */
export const EARLY_WORKER_END_MS = 250;

/**
 * Counts the workers that end early, and trips once `WORKER_CHURN_LIMIT` of
 * them do within `WORKER_CHURN_WINDOW_MS`. Node can abort a process whose
 * workers end within moments of a debugger setting them up, all the more once
 * a binding is added to them, as logpoints do: on a pool that recycles its
 * workers within milliseconds that takes from seconds to minutes. Once
 * tripped, no new worker is set up, which keeps the number of such workers
 * small; a worker started meanwhile still runs, only without a debugger.
 */
export class WorkerChurnGuard {
  private readonly ends: number[] = [];
  private isTripped = false;

  public constructor(private readonly onTrip?: (endedWorkers: number, windowMs: number) => void) {}

  public get tripped(): boolean {
    return this.isTripped;
  }

  public noteEnd(now = performance.now()): void {
    if (this.isTripped) {
      return;
    }
    this.ends.push(now);
    while ((this.ends[0] ?? now) < now - WORKER_CHURN_WINDOW_MS) {
      this.ends.shift();
    }
    if (this.ends.length >= WORKER_CHURN_LIMIT) {
      this.isTripped = true;
      this.onTrip?.(this.ends.length, WORKER_CHURN_WINDOW_MS);
    }
  }
}

/**
 * True when `session` is a worker that ended on its own, as a pool recycles
 * its workers, while the group goes on with its other isolates. Node reports
 * the end of the worker's default context first, may then answer the worker's
 * pending requests with errors, and only then reports the worker detached,
 * when the group removes its session; either sign counts. A worker the group
 * holds as its only open session, as with `--worker-id`, never ends on its
 * own: its end, or the end of the whole connection, ends the command.
 */
export function endedOnItsOwn(session: InspectorSession, group: InspectorSessionGroup): boolean {
  if (session.isolate?.kind !== "worker") {
    return false;
  }
  const sessions = group.list();
  const othersOpen = sessions.some((candidate) => candidate !== session && !candidate.client.isClosed);
  return othersOpen && (session.debuggerState.isolateEnded === true || !sessions.includes(session));
}
