// cspell:words lstart
import type * as NodeFsPromises from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
}

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn<
    (file: string, args: readonly string[], options: object) => Promise<CommandOutput>
  >(),
  readFile: vi.fn<(path: string, options: object) => Promise<string>>(),
}));

// The real execFile exposes its promise form through util.promisify.custom.
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.execFileAsync }) };
});

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFsPromises>()),
  readFile: mocks.readFile,
}));

const { inspectProcessIdentity, readProcessIdentity } = await import(
  "../../src/debug-session/process-identity.js"
);

const DARWIN_START = "Wed Jul 29 01:16:23 2026";

function linuxStatLine(startTime: string): string {
  const fieldsThreeThroughTwentyOne = Array.from({ length: 19 }, (_unused, index) =>
    index === 0 ? "S" : index.toString()
  );
  return `4242 (node) ${fieldsThreeThroughTwentyOne.join(" ")} ${startTime} 23 24\n`;
}

function errorWithCode(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function usePlatform(platform: NodeJS.Platform): void {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Linux process identity", () => {
  it("reads the start time from /proc/<pid>/stat and forwards the caller signal", async () => {
    usePlatform("linux");
    mocks.readFile.mockResolvedValue(linuxStatLine("987654"));
    const controller = new AbortController();

    await expect(readProcessIdentity(4_242, controller.signal)).resolves.toBe("linux:v1:987654");
    expect(mocks.readFile).toHaveBeenCalledWith("/proc/4242/stat", {
      encoding: "utf8",
      signal: controller.signal,
    });
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  });

  it("returns no identity for a stat line without a start time", async () => {
    usePlatform("linux");
    mocks.readFile.mockResolvedValue("4242 (node) S 1 2\n");

    await expect(readProcessIdentity(4_242)).resolves.toBeUndefined();
  });

  it.each(["ENOENT", "EACCES"])("returns no identity when /proc stat fails with %s", async (code) => {
    usePlatform("linux");
    mocks.readFile.mockRejectedValue(errorWithCode(code));

    await expect(readProcessIdentity(4_242)).resolves.toBeUndefined();
  });

  it("propagates caller cancellation while /proc is read", async () => {
    usePlatform("linux");
    const controller = new AbortController();
    mocks.readFile.mockImplementation(async (): Promise<string> => {
      controller.abort();
      throw Object.assign(errorWithCode("ABORT_ERR"), { name: "AbortError" });
    });

    await expect(readProcessIdentity(4_242, controller.signal)).rejects.toMatchObject({
      code: "ABORTED",
      message: "Process identity inspection was aborted.",
    });
  });

  it("compares the persisted token with the live start time", async () => {
    usePlatform("linux");
    mocks.readFile.mockResolvedValue(linuxStatLine("987654"));

    await expect(inspectProcessIdentity(4_242, "linux:v1:987654")).resolves.toBe("match");
    await expect(inspectProcessIdentity(4_242, "linux:v1:111")).resolves.toBe("mismatch");
  });

  it("cannot compare a token when the live process identity is unreadable", async () => {
    usePlatform("linux");
    mocks.readFile.mockRejectedValue(errorWithCode("ENOENT"));

    await expect(inspectProcessIdentity(4_242, "linux:v1:987654")).resolves.toBe("unavailable");
  });
});

describe("Darwin process identity", () => {
  it("reads lstart through ps with a fixed locale and timezone", async () => {
    usePlatform("darwin");
    mocks.execFileAsync.mockResolvedValue({ stdout: `${DARWIN_START}\n`, stderr: "" });
    const controller = new AbortController();

    await expect(readProcessIdentity(4_242, controller.signal)).resolves.toBe(
      `darwin:v1:${DARWIN_START}`,
    );
    expect(mocks.execFileAsync).toHaveBeenCalledWith(
      "ps",
      ["-p", "4242", "-o", "lstart="],
      {
        env: expect.objectContaining({ LC_ALL: "C", TZ: "UTC" }),
        signal: controller.signal,
        timeout: 2_000,
      },
    );
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it("returns no identity when ps prints no start time", async () => {
    usePlatform("darwin");
    mocks.execFileAsync.mockResolvedValue({ stdout: "\n", stderr: "" });

    await expect(readProcessIdentity(4_242)).resolves.toBeUndefined();
    expect(mocks.execFileAsync).toHaveBeenCalledWith(
      "ps",
      ["-p", "4242", "-o", "lstart="],
      { env: expect.objectContaining({ LC_ALL: "C", TZ: "UTC" }), timeout: 2_000 },
    );
  });

  it("returns no identity when ps fails for an exited process", async () => {
    usePlatform("darwin");
    mocks.execFileAsync.mockRejectedValue(
      Object.assign(new Error("Command failed: ps -p 4242 -o lstart="), {
        code: 1,
        stderr: "",
        stdout: "",
      }),
    );

    await expect(readProcessIdentity(4_242)).resolves.toBeUndefined();
  });
});

describe("process identity guards", () => {
  it("keeps PID-only compatibility on Windows without inspecting the process", async () => {
    usePlatform("win32");

    await expect(readProcessIdentity(4_242)).resolves.toBeUndefined();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN])("returns no identity for the invalid PID %s", async (pid) => {
    usePlatform("linux");

    await expect(readProcessIdentity(pid)).resolves.toBeUndefined();
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it("rejects an already-aborted request before touching the system", async () => {
    usePlatform("linux");
    const controller = new AbortController();
    controller.abort();

    await expect(readProcessIdentity(4_242, controller.signal)).rejects.toMatchObject({
      code: "ABORTED",
    });
    await expect(
      inspectProcessIdentity(4_242, "linux:v1:987654", controller.signal),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(mocks.readFile).not.toHaveBeenCalled();
  });
});
