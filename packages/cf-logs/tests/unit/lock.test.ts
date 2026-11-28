import { mkdir, mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { withFileLock } from "../../src/lock.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    }),
  );
  tempDirs.length = 0;
});

describe("withFileLock", () => {
  it("creates the lock directory automatically and runs the work", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cf-logs-lock-"));
    tempDirs.push(tempDir);
    const lockPath = join(tempDir, "nested", "state.lock");

    const result = await withFileLock(lockPath, async () => "done");

    expect(result).toBe("done");
  });

  it("waits for an existing lock file to disappear before running the work", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cf-logs-lock-"));
    tempDirs.push(tempDir);
    const lockDir = join(tempDir, "nested");
    const lockPath = join(lockDir, "state.lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(lockPath, "busy", "utf8");
    setTimeout(() => {
      void unlink(lockPath).catch(() => undefined);
    }, 100);

    const result = await withFileLock(lockPath, async () => "after-wait");

    expect(result).toBe("after-wait");
  });

  it("throws after the configured timeout when the lock never releases", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cf-logs-lock-"));
    tempDirs.push(tempDir);
    const lockPath = join(tempDir, "stuck.lock");
    await writeFile(lockPath, "stuck", "utf8");

    await expect(
      withFileLock(lockPath, async () => "never", { timeoutMs: 150, pollMs: 25 }),
    ).rejects.toThrow(/Timed out acquiring file lock/);
  });

  it("rethrows lock open failures other than an existing lock without waiting", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cf-logs-lock-"));
    tempDirs.push(tempDir);
    const lockPath = join(tempDir, `${"x".repeat(300)}.lock`);
    const work = vi.fn(async () => "never");

    await expect(withFileLock(lockPath, work, { timeoutMs: 60_000 })).rejects.toMatchObject({
      code: "ENAMETOOLONG",
    });
    expect(work).not.toHaveBeenCalled();
  });

  it("returns the work result when the lock file vanished before release", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cf-logs-lock-"));
    tempDirs.push(tempDir);
    const lockPath = join(tempDir, "vanishing.lock");

    const result = await withFileLock(lockPath, async () => {
      await unlink(lockPath);
      return "done";
    });

    expect(result).toBe("done");
    await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
