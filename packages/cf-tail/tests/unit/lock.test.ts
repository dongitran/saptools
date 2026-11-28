import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withFileLock } from "../../src/lock.js";

let tmpDir = "";
let lockPath = "";

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "cf-tail-lock-"));
  lockPath = join(tmpDir, "nested", "store.lock");
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(tmpDir, { recursive: true, force: true });
});

// Only setTimeout and Date are faked, so the real file system and setImmediate keep working.
function useLockClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}

// The lock polls with setTimeout, so a pending fake timer means it found the lock held and is waiting.
async function untilLockPollIsPending(): Promise<void> {
  for (let turn = 0; turn < 1000; turn += 1) {
    if (vi.getTimerCount() > 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error("The lock never scheduled a poll timer");
}

async function holdLockElsewhere(): Promise<void> {
  await mkdir(join(tmpDir, "nested"), { recursive: true });
  await writeFile(lockPath, "held by another process", "utf8");
}

describe("withFileLock", () => {
  it("creates the lock directory, holds the lock during the work, and removes it afterwards", async () => {
    const result = await withFileLock(lockPath, async (): Promise<string> => {
      await access(lockPath);
      return "done";
    });

    expect(result).toBe("done");
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("releases the lock when the work fails", async () => {
    await expect(
      withFileLock(lockPath, async (): Promise<never> => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("waits for a lock held elsewhere to be released before running the work", async () => {
    useLockClock();
    await holdLockElsewhere();
    const work = vi.fn(async (): Promise<string> => "done");

    const outcome = withFileLock(lockPath, work, { timeoutMs: 1_000, pollMs: 100 });
    await untilLockPollIsPending();
    expect(work).not.toHaveBeenCalled();
    await unlink(lockPath);
    vi.advanceTimersByTime(100);

    await expect(outcome).resolves.toBe("done");
    expect(work).toHaveBeenCalledOnce();
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("gives up with a descriptive error when the lock is not released in time", async () => {
    useLockClock();
    await holdLockElsewhere();
    const work = vi.fn(async (): Promise<string> => "done");

    const outcome = expect(
      withFileLock(lockPath, work, { timeoutMs: 1_000, pollMs: 100 }),
    ).rejects.toThrow(`Timed out acquiring file lock at ${lockPath}`);
    await untilLockPollIsPending();
    vi.advanceTimersByTime(1_001);

    await outcome;
    expect(work).not.toHaveBeenCalled();
    await expect(readFile(lockPath, "utf8")).resolves.toBe("held by another process");
  });

  it("rethrows file errors other than an existing lock without waiting", async () => {
    const work = vi.fn(async (): Promise<string> => "done");
    const unusablePath = join(tmpDir, `${"x".repeat(300)}.lock`);

    await expect(withFileLock(unusablePath, work)).rejects.toMatchObject({ code: "ENAMETOOLONG" });
    expect(work).not.toHaveBeenCalled();
  });

  it("still returns the work result when the lock file is already gone at release", async () => {
    const result = await withFileLock(lockPath, async (): Promise<string> => {
      await unlink(lockPath);
      return "done";
    });

    expect(result).toBe("done");
  });

  it("surfaces a release failure other than a missing lock file", async () => {
    const outcome = withFileLock(lockPath, async (): Promise<string> => {
      await unlink(lockPath);
      await mkdir(lockPath);
      return "done";
    });

    await expect(outcome).rejects.toMatchObject({ code: expect.stringMatching(/^(EISDIR|EPERM)$/) });
  });
});
