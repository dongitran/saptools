import { readdirSync, readFileSync } from "node:fs";
import { hostname as getHostname } from "node:os";
import nodeProcess from "node:process";

import {
  inspectRecordedProcess,
  startupExpired,
} from "../debug-session/session-process.js";
import { inspectPortOwnership } from "../port.js";
import type { ActiveSession } from "../types.js";

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

// Linux process state from /proc/<pid>/stat, read after the parenthesised command name.
function linuxProcessStat(pid: number): readonly string[] | undefined {
  if (nodeProcess.platform !== "linux") {
    return undefined;
  }
  try {
    const stat = readFileSync(`/proc/${pid.toString()}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return undefined;
  }
}

function hasExited(state: string | undefined): boolean {
  return state === "Z" || state === "X";
}

// An exited process holds no port, but kill(pid, 0) succeeds until its parent reaps it, which a
// suspended controller never does; on Linux the recorded process state decides. A process whose
// main thread exited also shows "Z" while its other threads still run, so it must have one thread.
function isZombie(pid: number): boolean {
  if (!hasExited(linuxProcessStat(pid)?.[0])) {
    return false;
  }
  try {
    const threads = /^Threads:\s*(\d+)$/m.exec(readFileSync(`/proc/${pid.toString()}/status`, "utf8"));
    return threads === null || Number(threads[1]) <= 1;
  } catch {
    return true;
  }
}

function hasLiveGroupMember(pgid: number): boolean {
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const fields = linuxProcessStat(Number(entry));
    if (fields?.[2] === pgid.toString() && !hasExited(fields[0])) {
      return true;
    }
  }
  return false;
}

export function isPidAlive(pid: number): boolean {
  try {
    nodeProcess.kill(pid, 0);
  } catch (error: unknown) {
    return errorCode(error) !== "ESRCH";
  }
  return pid < 0 || !isZombie(pid);
}

export function isProcessGroupAlive(pid: number): boolean {
  if (nodeProcess.platform === "win32" || !isPidAlive(-pid)) {
    return false;
  }
  // kill(-pgid, 0) also succeeds for a group whose only member is its unreaped, exited leader.
  return !isZombie(pid) || hasLiveGroupMember(pid);
}

export function isPidOrGroupAlive(pid: number): boolean {
  return isPidAlive(pid) || isProcessGroupAlive(pid);
}

export type SessionHealthStatus = "healthy" | "stale" | "unverified";

export interface SessionHealthVerdict {
  readonly status: SessionHealthStatus;
  readonly reason: string;
}

async function readySessionHealth(
  session: ActiveSession,
  signal?: AbortSignal,
): Promise<SessionHealthVerdict> {
  const tunnelPid = session.tunnelPid;
  if (tunnelPid === undefined) {
    return { status: "stale", reason: "recorded tunnel PID is missing" };
  }
  const processVerdict = await inspectRecordedProcess(
    tunnelPid,
    session.tunnelProcessIdentity,
    isPidAlive,
    signal,
  );
  if (processVerdict === "dead" && isProcessGroupAlive(tunnelPid)) {
    return {
      status: "unverified",
      reason: "tunnel leader exited while its process group is still alive",
    };
  }
  if (processVerdict === "dead" || processVerdict === "mismatch") {
    return { status: "stale", reason: "recorded tunnel process is gone or was reused" };
  }
  if (processVerdict === "unavailable") {
    return { status: "unverified", reason: "recorded tunnel identity could not be inspected" };
  }
  const ownership = await inspectPortOwnership(session.localPort, tunnelPid, signal);
  if (ownership.status === "owned") {
    return { status: "healthy", reason: "recorded tunnel owns the local port" };
  }
  if (ownership.status === "unverified") {
    return { status: "unverified", reason: ownership.reason };
  }
  return {
    status: "unverified",
    reason: ownership.status === "not-owned"
      ? `recorded live tunnel no longer owns the local port; observed PID(s) ${ownership.pids.join(", ")}`
      : "recorded live tunnel no longer has a listening local port",
  };
}

async function startingSessionHealth(
  session: ActiveSession,
  signal?: AbortSignal,
): Promise<SessionHealthVerdict> {
  if (startupExpired(session)) {
    if (session.tunnelPid !== undefined) {
      return await readySessionHealth(session, signal);
    }
    return { status: "stale", reason: "startup exceeded its maximum supported age" };
  }
  const controllerPid = session.controllerPid ?? session.pid;
  const processVerdict = await inspectRecordedProcess(
    controllerPid,
    session.controllerProcessIdentity,
    isPidAlive,
    signal,
  );
  if (processVerdict === "match") {
    return { status: "healthy", reason: "startup controller identity matches" };
  }
  if (processVerdict === "unavailable") {
    return { status: "unverified", reason: "startup controller identity could not be inspected" };
  }
  if (session.tunnelPid === undefined) {
    return { status: "stale", reason: "startup controller is gone or was reused" };
  }
  return await readySessionHealth(session, signal);
}

export async function inspectSessionHealth(
  session: ActiveSession,
  host = getHostname(),
  signal?: AbortSignal,
): Promise<SessionHealthVerdict> {
  if (session.hostname !== host) {
    return { status: "stale", reason: "session belongs to another host" };
  }
  return session.status === "ready"
    ? await readySessionHealth(session, signal)
    : await startingSessionHealth(session, signal);
}

export async function filterStaleSessions(
  sessions: readonly ActiveSession[],
  signal?: AbortSignal,
): Promise<readonly ActiveSession[]> {
  const host = getHostname();
  const verdicts = await Promise.all(
    sessions.map(async (session): Promise<readonly [ActiveSession, SessionHealthVerdict]> => [
      session,
      await inspectSessionHealth(session, host, signal),
    ]),
  );
  return verdicts
    .filter(([, verdict]) => verdict.status !== "stale")
    .map(([session]) => session);
}
