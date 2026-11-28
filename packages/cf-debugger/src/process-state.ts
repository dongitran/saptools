import { readdirSync, readFileSync } from "node:fs";
import nodeProcess from "node:process";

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

/**
 * Whether a process that kill(pid, 0) still finds has in fact exited and is only waiting to be
 * reaped, which a suspended parent never does. Linux reports it as "Z"; a process whose main thread
 * exited shows "Z" too while its other threads still run, so it must also have a single thread.
 * Other platforms always answer false.
 */
export function isUnreapedExit(pid: number): boolean {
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

/** Whether a Linux process group has any member that has not exited. */
export function hasLiveGroupMember(pgid: number): boolean {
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
