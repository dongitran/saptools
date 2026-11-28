import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A stand-in `cf` that records the environment it ran with and, when asked to, never finishes. */
const PROBE_CF = `
import { renameSync, writeFileSync } from "node:fs";
if (process.env.PROBE_CF_STDERR_KB !== undefined) {
  process.stderr.write("a.".repeat(Number(process.env.PROBE_CF_STDERR_KB) * 512));
  process.stderr.write("\\nAuthorization: Bearer abc.def.ghi\\nFAILED: the request was refused\\n");
  // Not process.exit(): that drops whatever of a large stderr write is still queued for the pipe.
  process.exitCode = 1;
} else if (process.argv.includes("curl")) {
  const seen = { pid: process.pid, cfHome: process.env.CF_HOME ?? null, cfTrace: process.env.CF_TRACE ?? null };
  // Written aside and renamed, so the test never reads a half-written record.
  writeFileSync(process.env.PROBE_CF_OUT + ".tmp", JSON.stringify(seen));
  renameSync(process.env.PROBE_CF_OUT + ".tmp", process.env.PROBE_CF_OUT);
  if (process.env.PROBE_CF_HANG === "1") {
    setTimeout(() => undefined, 60_000);
  } else {
    process.stdout.write("{}");
  }
}
`;

interface ProbeRecord {
  readonly pid: number;
  readonly cfHome: string | null;
  readonly cfTrace: string | null;
}

let dir: string;
let outFile: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cf-log-search-cf-process-"));
  outFile = join(dir, "seen.json");
  const script = join(dir, "probe-cf.mjs");
  writeFileSync(script, PROBE_CF);
  process.env["CF_LOG_SEARCH_CF_BIN"] = script;
  process.env["PROBE_CF_OUT"] = outFile;
  vi.resetModules();
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function probeRecord(): Promise<ProbeRecord> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    if (existsSync(outFile)) {
      return JSON.parse(readFileSync(outFile, "utf8")) as ProbeRecord;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the stand-in cf never started");
}

describe("cf child processes", () => {
  it("runs cf with CF_TRACE off, so an inherited trace setting cannot dump tokens", async () => {
    process.env["CF_TRACE"] = "true";
    const { cfCurl, withCfSession } = await import("../../src/cf.js");

    await withCfSession(async (ctx) => await cfCurl("/v3/info", ctx));

    expect((await probeRecord()).cfTrace).toBe("false");
  });

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("kills a running cf and removes its CF_HOME on %s", async (signal) => {
    // A signal sent to this process alone (a supervisor, `timeout`, a closed terminal) does not
    // reach the cf child, which would go on writing tokens into a CF_HOME cleanup had removed.
    process.env["PROBE_CF_HANG"] = "1";
    const { cfCurl, withCfSession } = await import("../../src/cf.js");
    const reRaised: unknown[] = [];
    const realKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
      if (pid === process.pid) {
        reRaised.push(signal);
        return true;
      }
      return realKill(pid, signal);
    });

    const running = withCfSession(async (ctx) => await cfCurl("/v3/info", ctx));
    const seen = await probeRecord();
    expect(isAlive(seen.pid)).toBe(true);

    process.emit(signal, signal);

    await expect(running).rejects.toThrow();
    expect(isAlive(seen.pid)).toBe(false);
    expect(seen.cfHome).not.toBeNull();
    expect(existsSync(seen.cfHome ?? "")).toBe(false);
    expect(reRaised).toEqual([signal]);
  });

  it("quotes only the redacted tail of a huge cf stderr, keeping what failed", async () => {
    process.env["PROBE_CF_STDERR_KB"] = "2048";
    const { cfCurl, withCfSession } = await import("../../src/cf.js");

    const error: unknown = await withCfSession(async (ctx) => await cfCurl("/v3/info", ctx)).catch((caught: unknown) => caught);

    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("FAILED: the request was refused");
    expect(message).toContain("Bearer [redacted]");
    expect(message).not.toContain("abc.def.ghi");
    expect(message.length).toBeLessThan(10_000);
  });

  it("redacts cf stderr in linear time", async () => {
    const { redactSecretLikeText } = await import("../../src/cf.js");
    const started = performance.now();
    redactSecretLikeText(`"${"key".repeat(60_000)}`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
