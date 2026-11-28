import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cfTailStoreLockPath, cfTailStorePath, saptoolsDir } from "../../src/paths.js";
import { clearTailStore, persistTailSnapshot, readTailStore } from "../../src/store.js";

const fakeHome = vi.hoisted(() => ({ dir: "" }));

// The default store lives under the home directory; point it at a temp dir so the real ~/.saptools is never touched.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOs>();
  return {
    ...actual,
    homedir: (): string => {
      if (fakeHome.dir.length === 0) {
        throw new Error("fake home directory is not set");
      }
      return fakeHome.dir;
    },
  };
});

const key = {
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
  org: "sample-org",
  space: "sample",
} as const;

beforeEach(async () => {
  fakeHome.dir = await mkdtemp(join(tmpdir(), "cf-tail-home-"));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(fakeHome.dir, { recursive: true, force: true });
  fakeHome.dir = "";
});

describe("default tail store", () => {
  it("keeps the store and its lock file under ~/.saptools", () => {
    expect(saptoolsDir()).toBe(join(fakeHome.dir, ".saptools"));
    expect(cfTailStorePath()).toBe(join(fakeHome.dir, ".saptools", "cf-tail-store.json"));
    expect(cfTailStoreLockPath()).toBe(join(fakeHome.dir, ".saptools", "cf-tail-store.lock"));
  });

  it("persists, reads, and clears ~/.saptools/cf-tail-store.json when no path is given", async () => {
    const entry = await persistTailSnapshot({ key, fetchedAt: "2026-04-12T09:14:40.000Z", apps: [] });

    const written: unknown = JSON.parse(await readFile(cfTailStorePath(), "utf8"));
    expect(written).toEqual({ version: 1, entries: [entry] });
    await expect(readTailStore()).resolves.toEqual({ version: 1, entries: [entry] });
    await clearTailStore();
    await expect(readTailStore()).resolves.toEqual({ version: 1, entries: [] });
  });

  it("waits on the shared ~/.saptools/cf-tail-store.lock before writing the default store", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await mkdir(saptoolsDir(), { recursive: true });
    await writeFile(cfTailStoreLockPath(), "held by another cf-tail process", "utf8");

    const cleared = clearTailStore();
    for (let turn = 0; turn < 1000 && vi.getTimerCount() === 0; turn += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await expect(access(cfTailStorePath())).rejects.toMatchObject({ code: "ENOENT" });
    await unlink(cfTailStoreLockPath());
    vi.runOnlyPendingTimers();
    await cleared;

    await expect(readTailStore()).resolves.toEqual({ version: 1, entries: [] });
    await expect(access(cfTailStoreLockPath())).rejects.toMatchObject({ code: "ENOENT" });
  });
});
