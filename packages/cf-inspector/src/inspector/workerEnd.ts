import type { InspectorSession, InspectorSessionGroup } from "./types.js";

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
