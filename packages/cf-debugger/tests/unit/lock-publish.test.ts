import { existsSync, readFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const linkBehavior = vi.hoisted(() => ({
  impl: undefined as undefined | ((from: string, to: string) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return {
    ...actual,
    link: vi.fn(async (from: string, to: string): Promise<void> => {
      await (linkBehavior.impl ?? actual.link)(from, to);
    }),
  };
});

const { withFileLock } = await import("../../src/lock.js");

describe("lock publication", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cf-debugger-lock-publish-"));
    linkBehavior.impl = undefined;
  });

  afterEach(async () => {
    vi.mocked(fsPromises.link).mockClear();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("never lets the lock path exist before its owner is written", async () => {
    const lockPath = join(tempDir, "state.lock");
    const seen: { lockExisted: boolean; pendingOwner: unknown }[] = [];
    const actual = await vi.importActual<typeof fsPromises>("node:fs/promises");
    linkBehavior.impl = async (from: string, to: string): Promise<void> => {
      seen.push({ lockExisted: existsSync(to), pendingOwner: JSON.parse(readFileSync(from, "utf8")) });
      await actual.link(from, to);
    };

    await withFileLock(lockPath, async (): Promise<void> => undefined);

    expect(fsPromises.link).toHaveBeenCalledWith(expect.stringMatching(/state\.lock\..+\.tmp$/), lockPath);
    expect(seen[0]).toMatchObject({
      lockExisted: false,
      pendingOwner: { pid: process.pid, version: "1" },
    });
  });

  it.each(["EPERM", "ENOTSUP", "ENOSYS", "EOPNOTSUPP", "EISDIR", "UNKNOWN"])(
    "falls back to an exclusive write when link() fails with %s",
    async (code) => {
      const lockPath = join(tempDir, "nolinks.lock");
      linkBehavior.impl = async (): Promise<void> => {
        throw Object.assign(new Error("hard links unsupported"), { code });
      };

      await expect(withFileLock(lockPath, async (): Promise<string> => "held")).resolves.toBe("held");
      expect((await readdir(tempDir)).filter((name) => name.startsWith("nolinks.lock"))).toEqual([]);
    },
  );
});
