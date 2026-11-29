import { CfInspectorError } from "../types.js";
import type { PauseEvent } from "../types.js";

import type { DebuggerState, InspectorSession } from "./types.js";

/** V8's answer to an evaluation in an isolate whose execution was terminated. */
export const TERMINATED_EXECUTION = "Execution was terminated";

interface TerminationGate {
  /** Evaluations sent to the isolate whose answers have not come yet. */
  readonly pending: Set<Promise<void>>;
  /** Set once an evaluation ran into a termination, with the pause it was sent in. */
  terminatedIn?: { readonly pause: PauseEvent | undefined };
}

const gates = new WeakMap<DebuggerState, TerminationGate>();

function gateOf(session: InspectorSession): TerminationGate {
  let gate = gates.get(session.debuggerState);
  if (gate === undefined) {
    gate = { pending: new Set() };
    gates.set(session.debuggerState, gate);
  }
  return gate;
}

/**
 * Sends a request that runs JavaScript in the isolate. When the app terminates
 * the isolate's execution, as `worker.terminate()` does to a paused worker,
 * such a request answers "Execution was terminated", and Node aborts the whole
 * process if a debugger then reads object properties there. The answer is
 * noted, so that `sendPropertyRead` refuses those reads.
 */
export async function sendEvaluation<T>(
  session: InspectorSession,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  if (!isGuarded(session)) {
    return await session.client.send<T>(method, params);
  }
  const gate = gateOf(session);
  const pause = session.debuggerState.currentPause;
  const request = session.client.send<T>(method, params);
  const answered = request.then(
    (result) => {
      if (mentionsTermination(result)) {
        gate.terminatedIn = { pause };
      }
    },
    (error: unknown) => {
      if (error instanceof Error && error.message.includes(TERMINATED_EXECUTION)) {
        gate.terminatedIn = { pause };
      }
    },
  );
  gate.pending.add(answered);
  void answered.finally(() => {
    gate.pending.delete(answered);
  });
  return await request;
}

/**
 * Sends a request that reads object properties. While evaluations sent before
 * it are unanswered, it waits for them: Node handles requests in order, and a
 * read handled after an evaluation that ran into a termination aborts the
 * process. Once one has, the read is refused for the rest of that pause.
 */
export async function sendPropertyRead<T>(
  session: InspectorSession,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  if (!isGuarded(session)) {
    return await session.client.send<T>(method, params);
  }
  const gate = gateOf(session);
  while (gate.pending.size > 0) {
    await Promise.all([...gate.pending]);
  }
  if (gate.terminatedIn !== undefined && gate.terminatedIn.pause === session.debuggerState.currentPause) {
    throw new CfInspectorError(
      "CDP_REQUEST_FAILED",
      `${method} was not sent: ${TERMINATED_EXECUTION} in this isolate, and reading its objects now would abort the process`,
    );
  }
  return await session.client.send<T>(method, params);
}

/**
 * Only a paused isolate is guarded: the abort comes from reads during a pause,
 * where captures read objects, while in an isolate that runs an evaluation can
 * await a promise for as long as it takes, and a read must not wait for it.
 */
function isGuarded(session: InspectorSession): boolean {
  return session.debuggerState.paused === true;
}

function mentionsTermination(result: unknown): boolean {
  if (typeof result !== "object" || result === null || !("exceptionDetails" in result)) {
    return false;
  }
  const details: unknown = result.exceptionDetails;
  if (typeof details !== "object" || details === null) {
    return false;
  }
  const text = "text" in details ? details.text : undefined;
  const exception = "exception" in details ? details.exception : undefined;
  const description = typeof exception === "object" && exception !== null && "description" in exception
    ? exception.description
    : undefined;
  return [text, description].some((value) => typeof value === "string" && value.includes(TERMINATED_EXECUTION));
}
