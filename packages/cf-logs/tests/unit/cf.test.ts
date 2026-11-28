import type { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.fn();
const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
  spawn: spawnMock,
}));

describe("cf transport", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("resolveApiEndpoint prefers explicit api endpoint and otherwise uses region mapping", async () => {
    const { resolveApiEndpoint } = await import("../../src/cf.js");

    expect(
      resolveApiEndpoint({
        apiEndpoint: "https://custom.example.com",
        region: "ap10",
      }),
    ).toBe("https://custom.example.com");

    expect(resolveApiEndpoint({ region: "ap10" })).toBe(
      "https://api.cf.ap10.hana.ondemand.com",
    );
  });

  it("resolveApiEndpoint throws for an unknown region", async () => {
    const { resolveApiEndpoint } = await import("../../src/cf.js");

    expect(() => resolveApiEndpoint({ region: "xx99" })).toThrow("Unknown CF region: xx99");
  });

  it("parseCfAppsOutput keeps only running counts from CF CLI output", async () => {
    const { parseCfAppsOutput } = await import("../../src/cf.js");

    const rows = parseCfAppsOutput(
      [
        "name  requested state  processes  routes",
        "demo-api  started  web:2/2, worker:0/1  demo.example.com",
        "demo-worker  stopped  web:0/1  -",
      ].join("\n"),
    );

    expect(rows).toEqual([
      { name: "demo-api", requestedState: "started", runningInstances: 2 },
      { name: "demo-worker", requestedState: "stopped", runningInstances: 0 },
    ]);
  });

  it("fetchRecentLogs runs cf api/auth/target/logs in sequence", async () => {
    execFileMock.mockImplementation(
      (
        _command: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        callback(null, "", "");
      },
    );
    execFileMock
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "sample-log-output", "");
        },
      );

    const { fetchRecentLogs } = await import("../../src/cf.js");
    const result = await fetchRecentLogs({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
      app: "demo-app",
      cfHomeDir: "/tmp/demo-cf-home",
      command: "sample-cf",
    });

    expect(result).toBe("sample-log-output");
    expect(execFileMock).toHaveBeenCalledTimes(4);
    expect(execFileMock).toHaveBeenNthCalledWith(
      4,
      "sample-cf",
      ["logs", "demo-app", "--recent"],
      expect.objectContaining({
        env: expect.objectContaining({ CF_HOME: "/tmp/demo-cf-home" }),
      }),
      expect.any(Function),
    );
  });

  it("fetchRecentLogs returns a safe message when cf logs fails", async () => {
    execFileMock
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(new Error("sample failure"), "", "App not found");
        },
      );

    const { fetchRecentLogs } = await import("../../src/cf.js");

    await expect(
      fetchRecentLogs({
        region: "ap10",
        email: "operator@example.test",
        password: "credential-placeholder",
        org: "sample-org",
        space: "sample",
        app: "missing-app",
      }),
    ).rejects.toThrow('Failed to fetch recent logs for app "missing-app".');
  });

  it("spawnLogStreamFromTarget uses the configured binary and CF_HOME", async () => {
    const fakeProcess = {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn(),
    } as unknown as EventEmitter;
    spawnMock.mockReturnValue(fakeProcess);

    const { spawnLogStreamFromTarget } = await import("../../src/cf.js");
    const handle = spawnLogStreamFromTarget({
      appName: "demo-app",
      cfHomeDir: "/tmp/demo-cf-home",
      command: "sample-cf",
    });

    expect(handle).toBeDefined();
    expect(spawnMock).toHaveBeenCalledWith(
      "sample-cf",
      ["logs", "demo-app"],
      expect.objectContaining({
        env: expect.objectContaining({ CF_HOME: "/tmp/demo-cf-home" }),
      }),
    );
  });

  it("runCfCommand retries on transient ECONNRESET and returns on recovery", async () => {
    execFileMock
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          const error = Object.assign(new Error("read ECONNRESET"), { stderr: "read ECONNRESET" });
          callback(error, "", "read ECONNRESET");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "recovered-output", "");
        },
      );

    const { fetchRecentLogsFromTarget } = await import("../../src/cf.js");
    const result = await fetchRecentLogsFromTarget({ appName: "demo-app" });

    expect(result).toBe("recovered-output");
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("runCfCommand does not retry on auth-style failures", async () => {
    execFileMock.mockImplementation(
      (
        _command: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const error = Object.assign(new Error("auth"), { stderr: "Credentials were rejected, please try again." });
        callback(error, "", "Credentials were rejected, please try again.");
      },
    );

    const { fetchRecentLogsFromTarget } = await import("../../src/cf.js");

    await expect(fetchRecentLogsFromTarget({ appName: "demo-app" })).rejects.toThrow(
      /Failed to fetch recent logs for app "demo-app"\./,
    );
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("fetchStartedAppsViaCfCli filters only started apps with running instances", async () => {
    execFileMock
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(null, "", "");
        },
      )
      .mockImplementationOnce(
        (
          _command: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(
            null,
            [
              "name  requested state  processes  routes",
              "demo-api  started  web:2/2  demo.example.com",
              "demo-worker  started  web:0/1  -",
              "demo-idle  stopped  web:1/1  -",
            ].join("\n"),
            "",
          );
        },
      );

    const { fetchStartedAppsViaCfCli } = await import("../../src/cf.js");
    const apps = await fetchStartedAppsViaCfCli({
      region: "ap10",
      email: "operator@example.test",
      password: "credential-placeholder",
      org: "sample-org",
      space: "sample",
    });

    expect(apps).toEqual([{ name: "demo-api", runningInstances: 2 }]);
  });
});

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

function respondWith(
  error: Error | null,
  stdout = "",
  stderr = "",
): (command: string, args: readonly string[], options: unknown, callback: ExecFileCallback) => void {
  return (_command, _args, _options, callback) => {
    callback(error, stdout, stderr);
  };
}

describe("cf transport edge cases", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resolveApiEndpoint reports missing and blank regions and ignores an empty api endpoint", async () => {
    const { resolveApiEndpoint } = await import("../../src/cf.js");

    expect(() => resolveApiEndpoint({ apiEndpoint: "" })).toThrow(/^Unknown CF region: <missing>$/);
    expect(() => resolveApiEndpoint({ region: "" })).toThrow(/^Unknown CF region: $/);
  });

  it("parseCfAppsOutput ignores output without a header and rows without a state", async () => {
    const { parseCfAppsOutput } = await import("../../src/cf.js");

    expect(parseCfAppsOutput("No apps found.")).toEqual([]);
    expect(
      parseCfAppsOutput(["name  requested state  processes  routes", "orphan-row", "demo-idle  stopped"].join("\n")),
    ).toEqual([{ name: "demo-idle", requestedState: "stopped", runningInstances: 0 }]);
  });

  it("runs node script cf commands through the current node binary", async () => {
    execFileMock.mockImplementation(respondWith(null, "log-output"));
    spawnMock.mockReturnValue({ killed: false, kill: vi.fn() });
    const { fetchRecentLogsFromTarget, spawnLogStreamFromTarget } = await import("../../src/cf.js");

    await expect(fetchRecentLogsFromTarget({ appName: "demo-app", command: "/opt/fake/cf.mjs" })).resolves.toBe(
      "log-output",
    );
    spawnLogStreamFromTarget({ appName: "demo-app", command: "fake-cf.JS" });

    expect(execFileMock).toHaveBeenCalledWith(
      process.execPath,
      ["/opt/fake/cf.mjs", "logs", "demo-app", "--recent"],
      expect.any(Object),
      expect.any(Function),
    );
    expect(spawnMock).toHaveBeenCalledWith(
      process.execPath,
      ["fake-cf.JS", "logs", "demo-app"],
      expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"] }),
    );
  });

  it("spawnLogStreamFromTarget stop() kills the child process only once", async () => {
    const child = {
      killed: false,
      kill: vi.fn(() => {
        child.killed = true;
        return true;
      }),
    };
    spawnMock.mockReturnValue(child);
    const { spawnLogStreamFromTarget } = await import("../../src/cf.js");

    const handle = spawnLogStreamFromTarget({ appName: "demo-app" });
    handle.stop();
    handle.stop();

    expect(handle.process).toBe(child);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("reports only the failure summary when the cf CLI fails without stderr", async () => {
    const failure = new Error("Command failed: cf logs demo-app --recent");
    execFileMock.mockImplementation(respondWith(failure, "", "   "));
    const { fetchRecentLogsFromTarget } = await import("../../src/cf.js");

    const attempt = fetchRecentLogsFromTarget({ appName: "demo-app" });

    await expect(attempt).rejects.toThrow(/^Failed to fetch recent logs for app "demo-app"\.$/);
    await expect(attempt).rejects.toHaveProperty("cause", failure);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("collapses whitespace in stderr detail and bounds it to 180 characters", async () => {
    execFileMock.mockImplementation(respondWith(new Error("Command failed"), "", `FAILED\n  ${"x".repeat(300)}`));
    const { fetchRecentLogsFromTarget } = await import("../../src/cf.js");

    await expect(fetchRecentLogsFromTarget({ appName: "demo-app" })).rejects.toThrow(
      `Failed to fetch recent logs for app "demo-app". (cli: FAILED ${"x".repeat(173)})`,
    );
  });

  it("keeps SAP credentials out of every recent-logs cf child env and hands them only to api and auth", async () => {
    vi.stubEnv("SAP_EMAIL", "operator@example.test");
    vi.stubEnv("SAP_PASSWORD", "credential-placeholder");
    vi.stubEnv("CF_USERNAME", undefined);
    vi.stubEnv("CF_PASSWORD", undefined);
    const envs: NodeJS.ProcessEnv[] = [];
    execFileMock.mockImplementation(
      (
        _command: string,
        _args: readonly string[],
        options: { readonly env: NodeJS.ProcessEnv },
        callback: ExecFileCallback,
      ) => {
        envs.push(options.env);
        callback(null, "", "");
      },
    );
    const { fetchRecentLogs } = await import("../../src/cf.js");

    await fetchRecentLogs({
      region: "ap10",
      email: "cli-user@example.test",
      password: "cli-credential-placeholder",
      org: "sample-org",
      space: "sample",
      app: "demo-app",
    });

    expect(envs).toHaveLength(4);
    for (const env of envs) {
      expect(env).not.toHaveProperty("SAP_EMAIL");
      expect(env).not.toHaveProperty("SAP_PASSWORD");
    }
    expect(envs.map((env) => env["CF_USERNAME"])).toEqual([
      "cli-user@example.test",
      "cli-user@example.test",
      undefined,
      undefined,
    ]);
    expect(envs.map((env) => env["CF_PASSWORD"])).toEqual([
      "cli-credential-placeholder",
      "cli-credential-placeholder",
      undefined,
      undefined,
    ]);
  });

  it("keeps SAP credentials out of the streaming cf child env", async () => {
    vi.stubEnv("SAP_EMAIL", "operator@example.test");
    vi.stubEnv("SAP_PASSWORD", "credential-placeholder");
    const envs: NodeJS.ProcessEnv[] = [];
    spawnMock.mockImplementation(
      (_command: string, _args: readonly string[], options: { readonly env: NodeJS.ProcessEnv }) => {
        envs.push(options.env);
        return { killed: false, kill: vi.fn() };
      },
    );
    const { spawnLogStreamFromTarget } = await import("../../src/cf.js");

    spawnLogStreamFromTarget({ appName: "demo-app", cfHomeDir: "/tmp/cf-logs-stream-home" });

    expect(envs).toHaveLength(1);
    expect(envs[0]).not.toHaveProperty("SAP_EMAIL");
    expect(envs[0]).not.toHaveProperty("SAP_PASSWORD");
    expect(envs[0]?.["CF_HOME"]).toBe("/tmp/cf-logs-stream-home");
  });
});
