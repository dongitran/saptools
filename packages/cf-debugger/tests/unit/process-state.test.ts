import type * as NodeFs from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proc: new Map<string, string>(),
}));

// Every /proc read comes from the table below, so the verdicts do not depend on real processes.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    readFileSync: vi.fn((path: string): string => {
      const content = mocks.proc.get(path);
      if (content === undefined) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      }
      return content;
    }),
    readdirSync: vi.fn((): readonly string[] => [
      ...new Set([...mocks.proc.keys()].map((path) => path.split("/")[2] ?? "")),
      "self",
    ]),
  };
});

const { hasLiveGroupMember, isUnreapedExit } = await import("../../src/process-state.js");

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function processEntry(pid: number, state: string, pgid: number, threads?: number): void {
  // The command name may contain spaces and parentheses; fields are read after the last ")".
  mocks.proc.set(`/proc/${pid.toString()}/stat`, `${pid.toString()} (node (x) y) ${state} 1 ${pgid.toString()} 1 0`);
  if (threads !== undefined) {
    mocks.proc.set(`/proc/${pid.toString()}/status`, `Name:\tnode\nState:\t${state}\nThreads:\t${threads.toString()}\n`);
  }
}

describe("process state on Linux", () => {
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  });

  afterEach(() => {
    mocks.proc.clear();
    if (originalPlatform !== undefined) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  it("treats an exited process that its parent never reaped as gone", () => {
    processEntry(41, "Z", 41, 1);
    processEntry(42, "X", 42);

    expect(isUnreapedExit(41)).toBe(true);
    expect(isUnreapedExit(42)).toBe(true);
  });

  it("keeps a process alive whose main thread exited while other threads still run", () => {
    // Linux reports such a process as "Z" too; calling it gone would let a lock be stolen.
    processEntry(43, "Z", 43, 3);

    expect(isUnreapedExit(43)).toBe(false);
  });

  it("keeps a running or unreadable process alive", () => {
    processEntry(44, "S", 44, 1);

    expect(isUnreapedExit(44)).toBe(false);
    expect(isUnreapedExit(45)).toBe(false);
  });

  it("finds a live member of a process group whose leader is unreaped", () => {
    processEntry(50, "Z", 50, 1);
    processEntry(51, "S", 50, 1);
    processEntry(60, "Z", 60, 1);
    processEntry(61, "Z", 60, 1);

    expect(hasLiveGroupMember(50)).toBe(true);
    expect(hasLiveGroupMember(60)).toBe(false);
  });

  it("answers false on other platforms", () => {
    processEntry(70, "Z", 70, 1);
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });

    expect(isUnreapedExit(70)).toBe(false);
  });
});
