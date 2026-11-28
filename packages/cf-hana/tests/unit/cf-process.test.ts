import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cfAppsDirect, cfEnvDirect, readCurrentCfTarget } from "../../src/cf.js";
import { interruptCleanup } from "../../src/interrupt-cleanup.js";

/** A stand-in `cf` run as a real child process: quick output, a failure, or a command that hangs. */
const FAKE_CF = `
const [command, app] = process.argv.slice(2);
if (command === "apps") {
  setTimeout(() => undefined, 30_000);
} else if (app === "missing-app") {
  process.stderr.write("App missing-app not found\\n");
  process.exit(1);
} else {
  process.stdout.write("VCAP_SERVICES: {}\\n");
}
`;

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cf-hana-cf-process-"));
  await writeFile(join(dir, "fake-cf.mjs"), FAKE_CF);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function useFakeCf(): void {
  vi.stubEnv("CF_HANA_CF_BIN", join(dir, "fake-cf.mjs"));
}

describe("real cf commands", () => {
  it("returns a command's output and stops tracking it once it exits", async () => {
    useFakeCf();
    const untrack = vi.fn();
    const trackProcess = vi.spyOn(interruptCleanup, "trackProcess").mockReturnValue(untrack);

    await expect(cfEnvDirect("app-demo")).resolves.toBe("VCAP_SERVICES: {}\n");

    expect(trackProcess).toHaveBeenCalledTimes(1);
    expect(untrack).toHaveBeenCalledTimes(1);
  });

  it("rejects with the command's stderr on the error, as util.promisify(execFile) did", async () => {
    useFakeCf();

    const error: unknown = await cfEnvDirect("missing-app").catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 1, stderr: "App missing-app not found\n", stdout: "" });
  });

  it("ends a running command with SIGKILL when interrupt cleanup stops it", async () => {
    useFakeCf();
    const stops: (() => void)[] = [];
    const untrack = vi.fn();
    vi.spyOn(interruptCleanup, "trackProcess").mockImplementation((stop) => {
      stops.push(stop);
      return untrack;
    });

    const pending = cfAppsDirect(20_000).catch((caught: unknown) => caught);
    expect(stops).toHaveLength(1);
    stops[0]?.();

    await expect(pending).resolves.toMatchObject({ signal: "SIGKILL" });
    expect(untrack).toHaveBeenCalledTimes(1);
  });

  it("reports a cf CLI missing from PATH instead of a missing CF target", async () => {
    vi.stubEnv("CF_HANA_CF_BIN", undefined);
    vi.stubEnv("PATH", join(dir, "no-cf-here"));

    await expect(readCurrentCfTarget()).rejects.toMatchObject({
      code: "CONFIG",
      message:
        "The cf CLI was not found on PATH. Install the Cloud Foundry CLI, or add the folder that holds cf to PATH.",
    });
  });

  it("names a CF_HANA_CF_BIN executable that does not exist", async () => {
    const missing = join(dir, "missing-cf");
    vi.stubEnv("CF_HANA_CF_BIN", missing);

    await expect(cfEnvDirect("app-demo")).rejects.toMatchObject({
      code: "CONFIG",
      message: `The cf CLI set in CF_HANA_CF_BIN was not found: ${missing}`,
    });
  });
});
