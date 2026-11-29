import type { CdpClient } from "../cdp/client.js";

import type { DebuggerState, InspectorSession } from "./types.js";

/** The reason of the pause Node makes on the first statement of an `--inspect-brk` process. */
const BREAK_ON_START_REASON = "Break on start";

/**
 * Learns whether the process waits for a debugger before it runs: Node then
 * reports NodeRuntime.waitingForDebugger before it answers NodeRuntime.enable.
 * A runtime without that domain counts as running.
 */
export async function trackWaitingForDebugger(client: CdpClient, state: DebuggerState): Promise<void> {
  const detach = client.on("NodeRuntime.waitingForDebugger", () => {
    state.waitingForDebugger = true;
  });
  try {
    await client.send("NodeRuntime.enable");
  } catch {
    // Not supported here: the process is taken to be running.
  } finally {
    detach();
  }
}

/**
 * Lets a process that waits for a debugger, as `node --inspect-brk` and
 * `--inspect-wait` make it, run; call it once its breakpoints are set. The
 * pause on the first statement that `--inspect-brk` then makes is resumed at
 * once. Returns whether the process was waiting; a running one is left alone.
 */
export async function runIfWaitingForDebugger(session: InspectorSession): Promise<boolean> {
  const state = session.debuggerState;
  if (state.waitingForDebugger !== true) {
    return false;
  }
  state.waitingForDebugger = false;
  // Set first: the pause can arrive before the answer.
  state.startedFromWait = true;
  await session.client.send("Runtime.runIfWaitingForDebugger");
  return true;
}

/** True for the pause on the first statement of a process that this session started. */
export function isOwnStartPause(reason: unknown, state: DebuggerState): boolean {
  return state.startedFromWait === true && reason === BREAK_ON_START_REASON;
}
