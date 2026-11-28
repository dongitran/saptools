import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

interface ExecFileOutput {
  readonly stdout: string;
  readonly stderr: string;
}

const CTX = { cfHomeDir: "/tmp/cf-events-test" };

const TARGET_OUTPUT = [
  "API endpoint:   https://api.cf.ap10.hana.ondemand.com",
  "API version:    3.180.0",
  "user:           user@example.com",
  "org:            demo-org",
  "space:          dev",
  "",
].join("\n");

/**
 * Node's real execFile carries a util.promisify.custom variant that resolves to
 * { stdout, stderr }; the mock mirrors that so `promisify(execFile)` behaves the same.
 */
function mockPromisifiedExecFile(
  run: (file: string, args: readonly string[], options: unknown) => Promise<ExecFileOutput>,
) {
  const promisified = vi.fn(run);
  const execFileMock = Object.assign(vi.fn(), { [promisify.custom]: promisified });
  vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
  return promisified;
}

function succeedWith(stdout: string) {
  return (_cmd: string, _args: readonly string[], _opts: unknown, cb: ExecFileCallback): void => {
    cb(null, stdout, "");
  };
}

function failWith(message: string, stderr: string) {
  return (_cmd: string, _args: readonly string[], _opts: unknown, cb: ExecFileCallback): void => {
    cb(Object.assign(new Error(message), { stderr }), "", stderr);
  };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("getRegionKeyForApi / getApiEndpointForRegion", () => {
  it("maps an API endpoint back to its region key, ignoring case, whitespace, and trailing slashes", async () => {
    const { getRegionKeyForApi } = await import("../../src/cf.js");
    expect(getRegionKeyForApi("  HTTPS://API.CF.EU10-004.HANA.ONDEMAND.COM//  ")).toBe("eu10-004");
  });

  it("returns undefined outside the known region map", async () => {
    const { getApiEndpointForRegion, getRegionKeyForApi } = await import("../../src/cf.js");
    expect(getRegionKeyForApi("https://api.cf.example.com")).toBeUndefined();
    expect(getApiEndpointForRegion("xx99")).toBeUndefined();
  });
});

describe("parseCfTargetOutput", () => {
  it("reads the endpoint, org, and space and derives the region key", async () => {
    const { parseCfTargetOutput } = await import("../../src/cf.js");
    expect(parseCfTargetOutput(TARGET_OUTPUT)).toEqual({
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
      orgName: "demo-org",
      spaceName: "dev",
      regionKey: "ap10",
    });
  });

  it("omits the region key for an endpoint outside the region map and accepts CRLF output", async () => {
    const { parseCfTargetOutput } = await import("../../src/cf.js");
    const target = parseCfTargetOutput(
      "API endpoint:   https://api.cf.example.com\r\norg:            demo-org\r\nspace:          dev\r\n",
    );
    expect(target).toEqual({
      apiEndpoint: "https://api.cf.example.com",
      orgName: "demo-org",
      spaceName: "dev",
    });
    expect(target).not.toHaveProperty("regionKey");
  });

  it("returns undefined when no org or space is targeted", async () => {
    const { parseCfTargetOutput } = await import("../../src/cf.js");
    const output = [
      "API endpoint:   https://api.cf.ap10.hana.ondemand.com",
      "API version:    3.180.0",
      "user:           user@example.com",
      "No org or space targeted, use 'cf target -o ORG -s SPACE'",
    ].join("\n");
    expect(parseCfTargetOutput(output)).toBeUndefined();
  });

  it("treats a field with an empty value as missing", async () => {
    const { parseCfTargetOutput } = await import("../../src/cf.js");
    const output = "API endpoint:   https://api.cf.ap10.hana.ondemand.com\norg:            demo-org\nspace:\n";
    expect(parseCfTargetOutput(output)).toBeUndefined();
  });
});

describe("readCurrentCfTarget", () => {
  it("runs `cf target` and parses the current target", async () => {
    vi.stubEnv("CF_EVENTS_CF_BIN", undefined);
    const promisified = mockPromisifiedExecFile(() =>
      Promise.resolve({ stdout: TARGET_OUTPUT, stderr: "" }),
    );
    const { readCurrentCfTarget } = await import("../../src/cf.js");
    await expect(readCurrentCfTarget()).resolves.toEqual({
      apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
      orgName: "demo-org",
      spaceName: "dev",
      regionKey: "ap10",
    });
    expect(promisified).toHaveBeenCalledWith(
      "cf",
      ["target"],
      expect.objectContaining({ timeout: 10_000 }),
    );
  });

  it.each(["/opt/fake/cf.mjs", "/opt/fake/cf.js"])(
    "runs the CF_EVENTS_CF_BIN script %s through Node",
    async (script) => {
      vi.stubEnv("CF_EVENTS_CF_BIN", script);
      const promisified = mockPromisifiedExecFile(() =>
        Promise.resolve({ stdout: TARGET_OUTPUT, stderr: "" }),
      );
      const { readCurrentCfTarget } = await import("../../src/cf.js");
      await expect(readCurrentCfTarget()).resolves.toMatchObject({ orgName: "demo-org", spaceName: "dev" });
      expect(promisified).toHaveBeenCalledOnce();
      const [file, args] = promisified.mock.calls[0] ?? [];
      expect(args).toEqual([script, "target"]);
      // Either Node launcher is acceptable: this path resolves `node` from PATH while runCfCommand uses
      // process.execPath, and unifying the two should not break this test.
      expect(["node", process.execPath]).toContain(file);
    },
  );

  it("returns undefined when `cf target` fails", async () => {
    vi.stubEnv("CF_EVENTS_CF_BIN", undefined);
    const promisified = mockPromisifiedExecFile(() =>
      Promise.reject(
        Object.assign(new Error("Command failed: cf target"), {
          code: 1,
          stderr: "Not logged in. Use 'cf login' to log in.",
        }),
      ),
    );
    const { readCurrentCfTarget } = await import("../../src/cf.js");
    await expect(readCurrentCfTarget()).resolves.toBeUndefined();
    expect(promisified).toHaveBeenCalledTimes(1);
  });
});

describe("runCfCommand", () => {
  it("returns stdout on success", async () => {
    const execFileMock = vi.fn(succeedWith("hello\n"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    const out = await runCfCommand(["orgs"], { cfHomeDir: "/tmp/cf-events-test" }, "Failed.");
    expect(out).toBe("hello\n");
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("retries transient failures before succeeding", async () => {
    const execFileMock = vi
      .fn()
      .mockImplementationOnce(failWith("boom", "connection timeout"))
      .mockImplementationOnce(succeedWith("recovered"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    const out = await runCfCommand(["orgs"], { cfHomeDir: "/tmp/cf-events-test" }, "Failed.");
    expect(out).toBe("recovered");
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry authentication failures", async () => {
    const execFileMock = vi.fn(failWith("denied", "Credentials were rejected"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    await expect(
      runCfCommand(["auth"], { cfHomeDir: "/tmp/cf-events-test" }, "Auth failed."),
    ).rejects.toThrow(/Auth failed/);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("runs a JavaScript CF_EVENTS_CF_BIN override through the current Node executable", async () => {
    vi.stubEnv("CF_EVENTS_CF_BIN", "/opt/fake/fake-cf.mjs");
    const execFileMock = vi.fn(succeedWith("ok"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    await expect(runCfCommand(["orgs"], CTX, "Failed.")).resolves.toBe("ok");
    expect(execFileMock).toHaveBeenCalledWith(
      process.execPath,
      ["/opt/fake/fake-cf.mjs", "orgs"],
      expect.anything(),
      expect.any(Function),
    );
  });

  it("gives the CLI the session CF_HOME and strips the SAP credentials from its environment", async () => {
    vi.stubEnv("CF_EVENTS_CF_BIN", undefined);
    vi.stubEnv("SAP_EMAIL", "user@example.com");
    vi.stubEnv("SAP_PASSWORD", "secret");
    const calls: { command: string; env: NodeJS.ProcessEnv }[] = [];
    const execFileMock = vi.fn(
      (
        command: string,
        _args: readonly string[],
        opts: { readonly env: NodeJS.ProcessEnv },
        cb: ExecFileCallback,
      ): void => {
        calls.push({ command, env: opts.env });
        cb(null, "ok", "");
      },
    );
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    await runCfCommand(["orgs"], CTX, "Failed.");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("cf");
    expect(calls[0]?.env["CF_HOME"]).toBe(CTX.cfHomeDir);
    expect(calls[0]?.env).not.toHaveProperty("SAP_EMAIL");
    expect(calls[0]?.env).not.toHaveProperty("SAP_PASSWORD");
  });

  it("reports only the failure message when the CLI fails without stderr", async () => {
    const execFileMock = vi.fn(failWith("spawn cf ENOENT", ""));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    const pending = runCfCommand(["orgs"], CTX, "Failed to list orgs.");
    await expect(pending).rejects.toThrow(/^Failed to list orgs\.$/);
    await expect(pending).rejects.toHaveProperty("cause.message", "spawn cf ENOENT");
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("omits the CLI detail when stderr is only whitespace", async () => {
    const execFileMock = vi.fn(failWith("Command failed: cf orgs", " \n\t \n"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    await expect(runCfCommand(["orgs"], CTX, "Failed to list orgs.")).rejects.toThrow(
      /^Failed to list orgs\.$/,
    );
  });

  it("collapses whitespace in stderr and caps the CLI detail at 180 characters", async () => {
    const stderr = `FAILED\n\n  ${"x".repeat(300)}\n`;
    const execFileMock = vi.fn(failWith("Command failed: cf orgs", stderr));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    await expect(runCfCommand(["orgs"], CTX, "Failed to list orgs.")).rejects.toThrow(
      `Failed to list orgs. (cli: FAILED ${"x".repeat(173)})`,
    );
  });

  it("fails fast with the bare failure message when execFile throws before spawning", async () => {
    // Node's execFile throws synchronously on invalid arguments, so the error carries no stderr.
    const spawnError = Object.assign(
      new TypeError("The argument 'file' cannot be empty. Received ''"),
      { code: "ERR_INVALID_ARG_VALUE" },
    );
    const execFileMock = vi.fn(() => {
      throw spawnError;
    });
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    const pending = runCfCommand(["orgs"], CTX, "Failed to list orgs.");
    await expect(pending).rejects.toThrow(/^Failed to list orgs\.$/);
    await expect(pending).rejects.toHaveProperty("cause", spawnError);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    "request timed out",
    "read: connection reset by peer",
    "503 Service Temporarily Unavailable",
    "dial tcp: lookup api.cf.ap10.hana.ondemand.com: network is unreachable",
    "read tcp 10.0.0.1:443: ECONNRESET",
    "connect ECONNREFUSED 10.0.0.1:443",
  ])("retries the transient CLI failure %j", async (stderr) => {
    const execFileMock = vi
      .fn()
      .mockImplementationOnce(failWith("Command failed: cf orgs", stderr))
      .mockImplementationOnce(succeedWith("recovered"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    vi.useFakeTimers();
    const pending = runCfCommand(["orgs"], CTX, "Failed.");
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBe("recovered");
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("backs off 120ms then 240ms between attempts and gives up after the third", async () => {
    const execFileMock = vi.fn(failWith("Command failed: cf orgs", "dial tcp: i/o timeout"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { runCfCommand } = await import("../../src/cf.js");
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const pending = runCfCommand(["orgs"], CTX, "Failed to list orgs.");
    const rejection = expect(pending).rejects.toThrow(
      "Failed to list orgs. (cli: dial tcp: i/o timeout)",
    );
    await vi.advanceTimersByTimeAsync(119);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(239);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(execFileMock).toHaveBeenCalledTimes(3);
    await rejection;
  });
});

describe("prepareCfCliSession", () => {
  it("runs api, auth, and target with credentials in the environment", async () => {
    const calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
    const execFileMock = vi.fn(
      (
        _cmd: string,
        args: readonly string[],
        opts: { readonly env: NodeJS.ProcessEnv },
        cb: ExecFileCallback,
      ): void => {
        calls.push({ args, env: opts.env });
        cb(null, "ok", "");
      },
    );
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { prepareCfCliSession } = await import("../../src/cf.js");
    await prepareCfCliSession(
      {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        orgName: "demo-org",
        spaceName: "dev",
        credentials: { email: "user@example.com", password: "secret" },
      },
      { cfHomeDir: "/tmp/cf-events-test" },
    );
    expect(calls).toHaveLength(3);
    expect(calls[0]?.args).toContain("api");
    expect(calls[1]?.args).toContain("auth");
    expect(calls[1]?.env["CF_USERNAME"]).toBe("user@example.com");
    expect(calls[1]?.env["CF_PASSWORD"]).toBe("secret");
    expect(calls[2]?.args).toEqual(["target", "-o", "demo-org", "-s", "dev"]);
  });
});

describe("cfAppGuid", () => {
  it("returns a trimmed GUID", async () => {
    const execFileMock = vi.fn(succeedWith("  a1b2c3d4-e5f6-7890-abcd-ef1234567890  \n"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { cfAppGuid } = await import("../../src/cf.js");
    expect(await cfAppGuid("orders-srv", { cfHomeDir: "/tmp/cf-events-test" })).toBe(
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    );
  });

  it("throws when the CLI returns an unexpected value", async () => {
    const execFileMock = vi.fn(succeedWith("FAILED: app not found"));
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { cfAppGuid } = await import("../../src/cf.js");
    await expect(cfAppGuid("ghost", { cfHomeDir: "/tmp/cf-events-test" })).rejects.toThrow(
      /Could not resolve/,
    );
  });
});

describe("cfCurl", () => {
  it("invokes cf curl with the requested path", async () => {
    let capturedArgs: readonly string[] = [];
    const execFileMock = vi.fn(
      (_cmd: string, args: readonly string[], _opts: unknown, cb: ExecFileCallback): void => {
        capturedArgs = args;
        cb(null, "{}", "");
      },
    );
    vi.doMock("node:child_process", () => ({ execFile: execFileMock }));
    const { cfCurl } = await import("../../src/cf.js");
    await cfCurl("/v3/apps/app-1", { cfHomeDir: "/tmp/cf-events-test" });
    expect(capturedArgs).toEqual(["curl", "/v3/apps/app-1"]);
  });
});

describe("withCfSession", () => {
  it("provides an ephemeral CF_HOME and removes it afterwards", async () => {
    const { withCfSession } = await import("../../src/cf.js");
    const { stat } = await import("node:fs/promises");
    let captured = "";
    const result = await withCfSession(async (ctx) => {
      captured = ctx.cfHomeDir;
      await expect(stat(ctx.cfHomeDir)).resolves.toBeDefined();
      return "done";
    });
    expect(result).toBe("done");
    await expect(stat(captured)).rejects.toThrow();
  });
});
