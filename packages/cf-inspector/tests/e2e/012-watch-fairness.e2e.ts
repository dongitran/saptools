import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { ensureCliBuilt, runCli, spawnFixture } from "./helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures", "012-two-workers.mjs");
const WORKER_FILE = resolve(HERE, "fixtures", "012-two-workers-worker.mjs");
const BEAT_AT = `fixtures/012-two-workers-worker.mjs:${(readFileSync(WORKER_FILE, "utf8")
  .split("\n")
  .findIndex((line) => line.includes("cf-inspector-two-workers")) + 1).toString()}`;

test.describe("a watch over workers that hit one line at different rates", () => {
  test("serves the quiet worker as well as the busy one", async () => {
    ensureCliBuilt();
    const fixture = await spawnFixture({ fixturePath: FIXTURE, readyText: "two-workers ready" });
    let result: Awaited<ReturnType<typeof runCli>>;
    try {
      result = await runCli([
        "watch", "--port", fixture.port.toString(), "--bp", BEAT_AT, "--capture", "name",
        "--duration", "4", "--max-events", "100000",
      ], 30_000);
    } finally {
      await fixture.close();
    }
    expect(result.exitCode, result.stderr).toBe(0);
    const counts = new Map<unknown, number>();
    for (const line of result.stdout.trim().split("\n")) {
      const event = JSON.parse(line) as { readonly captures?: readonly { readonly value?: unknown }[] };
      const name = event.captures?.[0]?.value;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    // A worker paused while another hit was captured is served in its turn,
    // however often the other one hits.
    expect(counts.get("\"quiet\"") ?? 0, JSON.stringify([...counts])).toBeGreaterThan(3);
    expect(counts.get("\"busy\"") ?? 0, JSON.stringify([...counts])).toBeGreaterThan(3);
  });
});
