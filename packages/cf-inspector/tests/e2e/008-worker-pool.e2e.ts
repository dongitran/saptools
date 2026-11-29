import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "008-worker-pool.mjs");
const WORKER_FILE = resolve(HERE, "fixtures", "008-worker-pool-worker.mjs");
const WORKER_AT = `fixtures/008-worker-pool-worker.mjs:${(readFileSync(WORKER_FILE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-worker-pool")) + 1).toString()}`;

/** Runs `run` against a pool whose workers each live `lifeMs[0]` to `lifeMs[1]` ms. */
async function withWorkerPool<T>(lifeMs: readonly [number, number], run: (port: string) => Promise<T>): Promise<T> {
  const fixture = await spawnFixture({
    fixturePath: FIXTURE,
    readyText: "worker-pool ready",
    env: { WORKER_LIFE_MIN_MS: lifeMs[0].toString(), WORKER_LIFE_MAX_MS: lifeMs[1].toString() },
  });
  try {
    return await run(fixture.port.toString());
  } finally {
    await fixture.close();
  }
}

function trailerOf(stderr: string): unknown {
  return JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}");
}

// Workers end while they are being armed, while they are paused, and while a
// hit is being captured; each takes only its own session with it.
test.describe("a pool that recycles its workers", () => {
  test("log keeps streaming", async () => {
    ensureCliBuilt();
    const logged = await withWorkerPool([20, 120], async (port) =>
      await runCli(["log", "--port", port, "--at", WORKER_AT, "--expr", "k", "--duration", "3"], 30_000));
    expect(logged.exitCode, logged.stderr).toBe(0);
    expect(trailerOf(logged.stderr)).toMatchObject({ stopped: "duration" });
    expect(logged.stdout).toContain("\"kind\":\"worker\"");
  });

  test("watch keeps watching and reports no hit of a worker that has ended", async () => {
    ensureCliBuilt();
    const watched = await withWorkerPool([100, 400], async (port) => await runCli([
      "watch", "--port", port, "--bp", WORKER_AT, "--capture", "k", "--duration", "3",
    ], 30_000));
    expect(watched.exitCode, watched.stderr).toBe(0);
    expect(trailerOf(watched.stderr)).toMatchObject({ stopped: "duration" });
    const events = watched.stdout.trim().split("\n").filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { readonly captures: readonly Record<string, unknown>[] });
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.captures[0], JSON.stringify(event)).not.toHaveProperty("error");
    }
  });

  test("snapshot and exception catch a worker's pause", async () => {
    ensureCliBuilt();
    await withWorkerPool([20, 120], async (port) => {
      for (let run = 0; run < 3; run += 1) {
        const snapshot = await runCli([
          "snapshot", "--port", port, "--bp", WORKER_AT, "--capture", "k", "--timeout", "10", "--quiet",
        ], 30_000);
        expect(snapshot.exitCode, snapshot.stderr).toBe(0);
        expect(JSON.parse(snapshot.stdout)).toMatchObject({ isolate: { kind: "worker" } });
      }
      const caught = await runCli(["exception", "--port", port, "--type", "caught", "--timeout", "10"], 30_000);
      expect(caught.exitCode, caught.stderr).toBe(0);
      expect(caught.stdout).toContain("cf-inspector-worker-pool-caught");
    });
  });
});
