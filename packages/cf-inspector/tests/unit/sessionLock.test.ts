import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Target } from "../../src/cli/commandTypes.js";
import {
  acquireDebugSessionLock,
  debugTargetIdentity,
} from "../../src/cli/sessionLock.js";
import { CfInspectorError } from "../../src/types.js";

const roots: string[] = [];
const portTarget: Target = { kind: "port", host: "127.0.0.1", port: 9229 };

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => {
    await rm(root, { recursive: true, force: true });
  }));
});

async function stateRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cf-inspector-lock-test-"));
  roots.push(root);
  return root;
}

describe("debug session lock", () => {
  it("acquires when free and releases only its own lock file", async () => {
    const root = await stateRoot();
    const lock = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 101,
      token: () => "owner",
      isProcessAlive: () => true,
    });
    const stored = JSON.parse(await readFile(lock.path, "utf8")) as Record<string, unknown>;
    expect(stored).toMatchObject({ pid: 101, token: "owner" });

    await lock.release();
    await expect(readFile(lock.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lock.release()).resolves.toBeUndefined();
  });

  it("refuses a second live owner with an actionable dedicated error", async () => {
    const root = await stateRoot();
    const first = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 201,
      token: () => "first",
      now: () => new Date("2026-07-23T01:02:03.000Z"),
      isProcessAlive: () => true,
    });
    let error: unknown;
    try {
      await acquireDebugSessionLock(portTarget, {
        stateRoot: root,
        pid: 202,
        token: () => "second",
        isProcessAlive: () => true,
      });
    } catch (caught: unknown) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CfInspectorError);
    expect(error).toMatchObject({ code: "TARGET_ALREADY_DEBUGGED" });
    expect((error as Error).message).toContain("PID 201");
    expect((error as Error).message).toContain("disrupt real application traffic");
    await first.release();
  });

  it("reclaims a lock whose recorded process is dead", async () => {
    const root = await stateRoot();
    const stale = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 301,
      token: () => "stale",
      isProcessAlive: () => true,
    });
    const replacement = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 302,
      token: () => "replacement",
      isProcessAlive: (pid) => pid !== 301,
    });

    await expect(readFile(stale.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await replacement.release();
  });

  it("does not delete a replacement lock when an old owner releases late", async () => {
    const root = await stateRoot();
    const stale = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 401,
      token: () => "stale",
      isProcessAlive: () => true,
    });
    const replacement = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 402,
      token: () => "replacement",
      isProcessAlive: (pid) => pid !== 401,
    });

    await stale.release();
    await expect(readFile(replacement.path, "utf8")).resolves.toContain("replacement");
    await replacement.release();
  });

  it("uses one identity for implicit target zero and localhost aliases", () => {
    expect(debugTargetIdentity(portTarget)).toBe(debugTargetIdentity({
      kind: "port",
      host: "localhost",
      port: 9229,
      targetIndex: 0,
      workerId: "7",
    }));
  });

  it("uses one identity for every spelling of a loopback address", () => {
    // Each of these reaches the same inspector.
    for (const host of ["127.1", "127.0.0.1", "0x7f.0.0.1", "LOCALHOST", "[::1]", "::1", "0:0:0:0:0:0:0:1"]) {
      expect(debugTargetIdentity({ ...portTarget, host }), host).toBe(debugTargetIdentity(portTarget));
    }
    expect(debugTargetIdentity({ ...portTarget, host: "127.0.0.2" })).not.toBe(debugTargetIdentity(portTarget));
  });

  it("reads an IPv4-mapped IPv6 address as the IPv4 address it maps", () => {
    // A connection to one reaches a listener on the IPv4 address.
    for (const host of ["[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "::ffff:7f00:1", "[0:0:0:0:0:ffff:7f00:1]"]) {
      expect(debugTargetIdentity({ ...portTarget, host }), host).toBe(debugTargetIdentity(portTarget));
    }
    expect(debugTargetIdentity({ ...portTarget, host: "[::ffff:10.0.0.5]" }))
      .toBe(debugTargetIdentity({ ...portTarget, host: "10.0.0.5" }));
    expect(debugTargetIdentity({ ...portTarget, host: "[::ffff:127.0.0.2]" })).not.toBe(debugTargetIdentity(portTarget));
  });

  it("keys CF locks by app identity even when one invocation supplies an API override", () => {
    const base: Target = {
      kind: "cf",
      region: "eu10",
      org: "example-org",
      space: "dev",
      app: "worker-app",
      tunnelTimeoutMs: 180_000,
    };
    expect(debugTargetIdentity(base)).toBe(debugTargetIdentity({
      ...base,
      apiEndpoint: "https://api.cf.eu10.example",
      workerId: "3",
    }));
  });

  it("fails closed on a newly-created corrupt contender", async () => {
    const root = await stateRoot();
    const lock = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 501,
      token: () => "owner",
      isProcessAlive: () => true,
    });
    await writeFile(lock.path, "incomplete", "utf8");

    await expect(acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 502,
      token: () => "contender",
      isProcessAlive: () => true,
    })).rejects.toMatchObject({ code: "TARGET_ALREADY_DEBUGGED" });
  });

  it("elects exactly one owner when two first contenders acquire simultaneously", async () => {
    const root = await stateRoot();
    const attempts = await Promise.allSettled([
      acquireDebugSessionLock(portTarget, {
        stateRoot: root,
        pid: 601,
        token: () => "a",
        isProcessAlive: () => true,
        getProcessStart: () => undefined,
      }),
      acquireDebugSessionLock(portTarget, {
        stateRoot: root,
        pid: 602,
        token: () => "b",
        isProcessAlive: () => true,
        getProcessStart: () => undefined,
      }),
    ]);
    const fulfilled = attempts.filter((attempt) => attempt.status === "fulfilled");
    const rejected = attempts.filter((attempt) => attempt.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: "TARGET_ALREADY_DEBUGGED" });
    if (fulfilled[0]?.status === "fulfilled") {
      await fulfilled[0].value.release();
    }
  });

  it("reclaims a live PID when its process-start fingerprint no longer matches", async () => {
    const root = await stateRoot();
    let start = "old-process-start";
    const stale = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 701,
      token: () => "stale",
      isProcessAlive: () => true,
      getProcessStart: () => start,
    });
    start = "reused-pid-start";
    const replacement = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 702,
      token: () => "replacement",
      isProcessAlive: () => true,
      getProcessStart: (pid) => pid === 701 ? start : "replacement-start",
    });

    await expect(readFile(stale.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await replacement.release();
  });

  it("tells a live owner whatever time zone the next command runs in", async () => {
    const root = await stateRoot();
    const previous = process.env["TZ"];
    process.env["TZ"] = "UTC";
    const owner = await acquireDebugSessionLock(portTarget, { stateRoot: root, token: () => "owner" });
    try {
      process.env["TZ"] = "Asia/Ho_Chi_Minh";
      await expect(acquireDebugSessionLock(portTarget, { stateRoot: root, token: () => "contender" }))
        .rejects.toMatchObject({ code: "TARGET_ALREADY_DEBUGGED" });
    } finally {
      if (previous === undefined) {
        delete process.env["TZ"];
      } else {
        process.env["TZ"] = previous;
      }
      await owner.release();
    }
  });

  it("keeps a live owner whose lock holds its start as an older version wrote it", async () => {
    const root = await stateRoot();
    // Before 0.10.5 the start was recorded as `ps` printed it in the writer's time zone.
    const owner = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 901,
      token: () => "owner",
      isProcessAlive: () => true,
      getProcessStart: () => "Mon Nov 30 03:50:06 2026",
    });
    await expect(acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 902,
      token: () => "contender",
      isProcessAlive: () => true,
      getProcessStart: (pid) => pid === 901 ? "Sun Nov 29 20:50:06 2026" : undefined,
      getLegacyProcessStart: (pid) => pid === 901 ? "Mon Nov 30 03:50:06 2026" : undefined,
    })).rejects.toMatchObject({ code: "TARGET_ALREADY_DEBUGGED" });
    await owner.release();
  });

  it("ignores a lock file that names no process, which no cf-inspector process writes", async () => {
    const root = await stateRoot();
    const key = createHash("sha256").update(debugTargetIdentity(portTarget)).digest("hex");
    await mkdir(join(root, "cf-inspector", "locks"), { recursive: true });
    await writeFile(join(root, "cf-inspector", "locks", `${key}.garbage.lock`), "garbage", "utf8");
    const lock = await acquireDebugSessionLock(portTarget, { stateRoot: root, pid: 801, isProcessAlive: () => true });
    await lock.release();
  });

  it.each([
    ["is no cf-inspector process", { command: "/sbin/init", start: undefined }],
    ["started after the lock was written", { command: undefined, start: "Tue Dec 01 03:00:00 2099" }],
  ] as const)("reclaims a lock without a process start whose live PID %s", async (_label, owner) => {
    const root = await stateRoot();
    const stale = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 1,
      token: () => "stale",
      isProcessAlive: () => true,
      getProcessStart: () => undefined,
    });
    await writeFile(stale.path, "{ corrupt", "utf8");
    const replacement = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 802,
      token: () => "replacement",
      isProcessAlive: () => true,
      getProcessStart: (pid) => pid === 1 ? owner.start : undefined,
      getProcessCommand: (pid) => pid === 1 ? owner.command : undefined,
    });
    await expect(readFile(stale.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await replacement.release();
  });

  it("keeps refusing while a live owner without a process start may be a cf-inspector process", async () => {
    const root = await stateRoot();
    const lock = await acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 803,
      token: () => "owner",
      isProcessAlive: () => true,
      getProcessStart: () => undefined,
    });
    await expect(acquireDebugSessionLock(portTarget, {
      stateRoot: root,
      pid: 804,
      token: () => "contender",
      isProcessAlive: () => true,
      getProcessStart: () => undefined,
      getProcessCommand: (pid) => pid === 803 ? "node /usr/lib/node_modules/@saptools/cf-inspector/dist/cli.js watch" : undefined,
    })).rejects.toMatchObject({ code: "TARGET_ALREADY_DEBUGGED" });
    await lock.release();
  });

  it("says which variable to fix when the lock directory cannot be used", async () => {
    const root = await stateRoot();
    const file = join(root, "a-file");
    await writeFile(file, "", "utf8");
    await expect(acquireDebugSessionLock(portTarget, { stateRoot: file }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("CF_INSPECTOR_STATE_DIR") as unknown });
  });
});
