import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readProcessIdentity } from "../../src/debug-session/process-identity.js";
import { withFileLock } from "../../src/lock.js";

describe("withFileLock", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cf-debugger-lock-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("serialises concurrent critical sections", async () => {
    const lockPath = join(tempDir, "a.lock");
    const events: string[] = [];

    const first = withFileLock(lockPath, async (): Promise<void> => {
      events.push("a:start");
      await new Promise((resolve) => setTimeout(resolve, 50));
      events.push("a:end");
    });

    const second = withFileLock(lockPath, async (): Promise<void> => {
      events.push("b:start");
      await new Promise((resolve) => setTimeout(resolve, 50));
      events.push("b:end");
    });

    await Promise.all([first, second]);

    expect(events).toHaveLength(4);
    const validOrderings = [
      ["a:start", "a:end", "b:start", "b:end"],
      ["b:start", "b:end", "a:start", "a:end"],
    ];
    expect(validOrderings).toContainEqual(events);
  });

  it("creates a private lock and hardens legacy parent permissions", async () => {
    const lockPath = join(tempDir, "private.lock");
    await chmod(tempDir, 0o755);

    await withFileLock(lockPath, async (): Promise<void> => {
      expect((await stat(tempDir)).mode & 0o777).toBe(0o700);
      expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
    });
  });

  it("releases the lock on error so later work proceeds", async () => {
    const lockPath = join(tempDir, "b.lock");

    await expect(
      withFileLock(lockPath, async (): Promise<void> => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const ran = await withFileLock(lockPath, async (): Promise<number> => {
      return 42;
    });
    expect(ran).toBe(42);
  });

  it("times out when the lock remains held", async () => {
    const lockPath = join(tempDir, "c.lock");
    let releaseLock: () => void = () => undefined;
    let holding: Promise<void> | undefined;
    const entered = new Promise<void>((resolve) => {
      const held = new Promise<void>((release) => {
        releaseLock = release;
      });
      holding = withFileLock(lockPath, async (): Promise<void> => {
        resolve();
        await held;
      });
    });

    await entered;
    await expect(
      withFileLock(
        lockPath,
        async (): Promise<number> => 1,
        { timeoutMs: 50, pollMs: 5 },
      ),
    ).rejects.toMatchObject({
      code: "STATE_LOCK_TIMEOUT",
      message: expect.stringMatching(
        new RegExp(`held by PID ${process.pid.toString()} on ${hostname()}.*local filesystem`),
      ),
    });

    releaseLock();
    await holding;
    const recovered = await withFileLock(lockPath, async (): Promise<number> => 2);
    expect(recovered).toBe(2);
  });

  it("recovers a lock owned by a dead process on this host", async () => {
    const lockPath = join(tempDir, "dead-owner.lock");
    await writeFile(lockPath, JSON.stringify({
      createdAt: new Date().toISOString(),
      hostname: hostname(),
      pid: 2_147_483_647,
      token: "dead-owner",
      version: "1",
    }), "utf8");

    await expect(withFileLock(lockPath, async (): Promise<string> => "recovered", {
      pollMs: 5,
      timeoutMs: 100,
    })).resolves.toBe("recovered");
  });

  it("recovers when a prior stale-lock recovery owner died", async () => {
    const lockPath = join(tempDir, "dead-recovery-owner.lock");
    const deadOwner = {
      hostname: hostname(),
      pid: 2_147_483_647,
      version: "1",
    } as const;
    await writeFile(lockPath, JSON.stringify({ ...deadOwner, token: "dead-owner" }), "utf8");
    await writeFile(
      `${lockPath}.recovery`,
      JSON.stringify({ ...deadOwner, token: "dead-recovery-owner" }),
      "utf8",
    );

    await expect(withFileLock(lockPath, async (): Promise<string> => "recovered", {
      pollMs: 5,
      timeoutMs: 500,
    })).resolves.toBe("recovered");
  });

  it.runIf(process.platform === "linux")(
    "reclaims a lock whose owner exited but was never reaped",
    async () => {
      // `setsid` exits at once and its parent has exec'd into `sleep`, so it stays a zombie: its PID
      // and start-time identity still answer, yet it can never release the lock.
      const parent = spawn("sh", ["-c", "setsid sleep 0 & echo $!; exec sleep 5"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        const [chunk] = (await once(parent.stdout, "data")) as [Buffer];
        const zombiePid = Number.parseInt(chunk.toString("utf8").trim(), 10);
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const procStat = await readFile(`/proc/${zombiePid.toString()}/stat`, "utf8").catch(() => "");
          if (procStat.slice(procStat.lastIndexOf(")") + 2).startsWith("Z")) {
            break;
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 50);
          });
        }
        const lockPath = join(tempDir, "zombie-owner.lock");
        const processIdentity = await readProcessIdentity(zombiePid);
        await writeFile(lockPath, JSON.stringify({
          hostname: hostname(),
          pid: zombiePid,
          ...(processIdentity === undefined ? {} : { processIdentity }),
          token: "zombie-owner",
          version: "1",
        }), "utf8");

        await expect(withFileLock(lockPath, async (): Promise<string> => "recovered", {
          pollMs: 5,
          timeoutMs: 1_000,
        })).resolves.toBe("recovered");
      } finally {
        parent.kill("SIGKILL");
      }
    },
  );

  it("recovers when a killed writer left both the lock and its recovery lock empty", async () => {
    const lockPath = join(tempDir, "empty-pair.lock");
    const recoveryPath = `${lockPath}.recovery`;
    await writeFile(lockPath, "", "utf8");
    await writeFile(recoveryPath, "", "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);
    await utimes(recoveryPath, oldTime, oldTime);

    await expect(withFileLock(lockPath, async (): Promise<string> => "recovered", {
      pollMs: 5,
      staleMs: 10,
      timeoutMs: 500,
    })).resolves.toBe("recovered");
  });

  it("leaves a fresh owner-less recovery lock alone", async () => {
    const lockPath = join(tempDir, "fresh-recovery.lock");
    const recoveryPath = `${lockPath}.recovery`;
    await writeFile(lockPath, "", "utf8");
    const oldTime = new Date(Date.now() - 120_000);
    await utimes(lockPath, oldTime, oldTime);
    await writeFile(recoveryPath, "", "utf8");

    await expect(withFileLock(lockPath, async (): Promise<string> => "unexpected", {
      pollMs: 5,
      staleMs: 60_000,
      timeoutMs: 100,
    })).rejects.toMatchObject({ code: "STATE_LOCK_TIMEOUT" });
    await expect(stat(recoveryPath)).resolves.toMatchObject({ size: 0 });
  });

  it("publishes a lock only with its owner already written", async () => {
    const lockPath = join(tempDir, "published.lock");

    const observed = await withFileLock(lockPath, async () => (await readFile(lockPath, "utf8")).trim());

    expect(JSON.parse(observed)).toMatchObject({ pid: process.pid, version: "1" });
    expect((await readdir(tempDir)).filter((name) => name.startsWith("published.lock"))).toEqual([]);
  });

  it("recovers an old legacy lock without owner metadata", async () => {
    const lockPath = join(tempDir, "legacy.lock");
    await writeFile(lockPath, "", "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    await expect(withFileLock(lockPath, async (): Promise<string> => "recovered", {
      pollMs: 5,
      staleMs: 10,
      timeoutMs: 100,
    })).resolves.toBe("recovered");
  });

  it("recovers a very old same-host lock whose legacy PID was reused", async () => {
    const lockPath = join(tempDir, "reused-legacy-owner.lock");
    await writeFile(lockPath, JSON.stringify({
      hostname: hostname(),
      pid: process.pid,
      token: "legacy-owner",
      version: "1",
    }), "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    await expect(withFileLock(lockPath, async (): Promise<string> => "recovered", {
      pollMs: 5,
      staleMs: 10,
      timeoutMs: 100,
    })).resolves.toBe("recovered");
  });

  it("reclaims a sufficiently old lock owned by another host", async () => {
    const lockPath = join(tempDir, "remote-owner.lock");
    await writeFile(lockPath, JSON.stringify({
      hostname: "another-host",
      pid: 999_999,
      token: "remote-owner",
      version: "1",
    }), "utf8");
    await chmod(lockPath, 0o644);
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    await expect(withFileLock(lockPath, async (): Promise<string> => "recovered", {
      pollMs: 5,
      staleMs: 10,
      timeoutMs: 100,
    })).resolves.toBe("recovered");
  });

  it("does not reclaim a recent lock owned by another host", async () => {
    const lockPath = join(tempDir, "recent-remote-owner.lock");
    await writeFile(lockPath, JSON.stringify({
      hostname: "another-host",
      pid: 999_999,
      token: "remote-owner",
      version: "1",
    }), "utf8");
    await chmod(lockPath, 0o644);

    await expect(withFileLock(lockPath, async (): Promise<void> => undefined, {
      pollMs: 5,
      staleMs: 1_000,
      timeoutMs: 30,
    })).rejects.toMatchObject({ code: "STATE_LOCK_TIMEOUT" });
    expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
  });
});
