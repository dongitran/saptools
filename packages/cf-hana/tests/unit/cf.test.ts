import { execFile } from "node:child_process";

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import {
  cfApi,
  cfApps,
  cfAppsDirect,
  cfAuth,
  cfEnv,
  cfEnvDirect,
  cfTargetSpace,
  extractCfEnvApplicationIdentity,
  parseCfAppsOutput,
  readCurrentCfTarget,
  resolveCfBin,
  withCfSession,
} from "../../src/cf.js";
import { interruptCleanup } from "../../src/interrupt-cleanup.js";

vi.mock("node:child_process", () => {
  return {
    execFile: vi.fn(),
  };
});

// Avoid actually removing things during tests when withCfSession is called
vi.mock("node:fs/promises", () => {
  return {
    rm: vi.fn(),
    mkdtemp: vi.fn().mockResolvedValue("/tmp/fake-cf-home"),
  };
});

describe("CF CLI retries for network resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries on network timeout and succeeds", async () => {
    const execFileMock = vi.mocked(execFile);
    let attempts = 0;
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      attempts++;
      if (attempts < 3) {
        const err = new Error("Timeout") as Error & { killed?: boolean };
        err.killed = true; // Simulate SIGKILL/timeout
        cb(err);
      } else {
        cb(null, "VCAP_SERVICES: {}", "");
      }
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = cfEnvDirect("my-app");
    
    // Fast-forward all retry delays
    await vi.runAllTimersAsync();
    const result = await promise;
    
    expect(attempts).toBe(3);
    expect(result).toBe("VCAP_SERVICES: {}");
    
    // Verify timeout options
    expect(execFileMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ timeout: 60000, killSignal: "SIGKILL" }),
      expect.any(Function)
    );
  });

  it("retries readCurrentCfTarget on network flakes (e.g. 502 bad gateway) and succeeds", async () => {
    const execFileMock = vi.mocked(execFile);
    let attempts = 0;
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      attempts++;
      if (attempts < 3) {
        const err = new Error("Request failed") as Error & { stderr?: string };
        err.stderr = "502 Bad Gateway";
        cb(err);
      } else {
        const stdout = `API endpoint:   https://api.cf.eu10-005.hana.ondemand.com\norg:            example-org\nspace:          space-demo`;
        cb(null, stdout, "");
      }
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = readCurrentCfTarget();
    
    await vi.runAllTimersAsync();
    const result = await promise;
    
    expect(attempts).toBe(3);
    expect(result).toEqual({
      apiEndpoint: "https://api.cf.eu10-005.hana.ondemand.com",
      orgName: "example-org",
      spaceName: "space-demo",
      regionKey: "eu10-005",
    });
  });

  it("fails fast without retrying on user errors", async () => {
    const execFileMock = vi.mocked(execFile);
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      const err = new Error("Command failed") as Error & { stderr?: string };
      err.stderr = "App not found";
      cb(err);
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = cfEnvDirect("my-app").catch((e: unknown) => e);
    
    await vi.runAllTimersAsync();
    const err = await promise;
    
    expect(err).toBeInstanceOf(Error);
    expect(execFileMock).toHaveBeenCalledTimes(1); // No retries!
  });

  it("fails fast without retrying on ENOENT (binary missing)", async () => {
    const execFileMock = vi.mocked(execFile);
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      const err = new Error("spawn cf ENOENT") as Error & { code?: string };
      err.code = "ENOENT";
      cb(err);
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = cfEnvDirect("my-app").catch((e: unknown) => e);
    
    await vi.runAllTimersAsync();
    const err = await promise;
    
    expect(err).toBeInstanceOf(Error);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("fails if it exhausts all retry attempts for a network flake", async () => {
    const execFileMock = vi.mocked(execFile);
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      const err = new Error("Connection reset") as Error & { stderr?: string };
      err.stderr = "connection reset";
      cb(err);
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = cfEnvDirect("my-app").catch((e: unknown) => e);
    
    await vi.runAllTimersAsync();
    const err = await promise;
    
    expect(err).toBeDefined();
    if (err instanceof Error) {
      expect(err.message).toBe("Connection reset");
    }
    expect(execFileMock).toHaveBeenCalledTimes(3); // CF_RETRY_ATTEMPTS is 3
  });

  it("retries cfAppsDirect on network timeout and succeeds", async () => {
    const execFileMock = vi.mocked(execFile);
    let attempts = 0;
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      attempts++;
      if (attempts < 3) {
        const err = new Error("Timeout") as Error & { killed?: boolean };
        err.killed = true;
        cb(err);
      } else {
        cb(null, "name   requested state\napp-a   started", "");
      }
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = cfAppsDirect();
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(attempts).toBe(3);
    expect(result).toContain("app-a");
    expect(execFileMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(["apps"]),
      expect.objectContaining({ timeout: 60000, killSignal: "SIGKILL" }),
      expect.any(Function),
    );
  });

  it("does not retry cfAppsDirect when a bounded timeoutMs is passed (single attempt)", async () => {
    const execFileMock = vi.mocked(execFile);
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      const err = new Error("Timeout") as Error & { killed?: boolean };
      err.killed = true;
      cb(err);
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = cfAppsDirect(5_000).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await promise;

    expect(err).toBeDefined();
    expect(execFileMock).toHaveBeenCalledTimes(1); // no retries, unlike the default policy
    expect(execFileMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(["apps"]),
      expect.objectContaining({ timeout: 5_000, killSignal: "SIGKILL" }),
      expect.any(Function),
    );
  });

  it("still applies the default timeout and retry policy for cfAppsDirect when no timeoutMs is passed", async () => {
    const execFileMock = vi.mocked(execFile);
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      const err = new Error("Connection reset") as Error & { stderr?: string };
      err.stderr = "connection reset";
      cb(err);
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = cfAppsDirect().catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    await promise;

    expect(execFileMock).toHaveBeenCalledTimes(3); // CF_RETRY_ATTEMPTS is still 3 by default
  });

  it("formats error messages and redacts passwords for cf auth", async () => {
    const execFileMock = vi.mocked(execFile);
    execFileMock.mockImplementation(((file: string, args: string[], options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      const err = new Error("Auth failed") as Error & { stderr?: string };
      err.stderr = "Invalid username or password";
      cb(err);
      return {} as unknown;
    }) as unknown as typeof execFile);

    const promise = withCfSession(ctx => cfAuth("admin", "secret-password", ctx)).catch((e: unknown) => e);
    
    await vi.runAllTimersAsync();
    const err = await promise;
    
    expect(err).toBeInstanceOf(Error);
    if (err instanceof Error) {
      expect(err.message).toBe("cf auth failed: Invalid username or password");
      expect(err.message).not.toContain("secret-password");
    }
  });
});

type ExecFileCallback = (error: Error | null, stdout?: string, stderr?: string) => void;

describe("cf commands and interrupt cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureTracking(): { readonly stops: (() => void)[]; readonly untrack: ReturnType<typeof vi.fn> } {
    const stops: (() => void)[] = [];
    const untrack = vi.fn();
    vi.spyOn(interruptCleanup, "trackProcess").mockImplementation((stop) => {
      stops.push(stop);
      return untrack;
    });
    return { stops, untrack };
  }

  it("tracks a running cf command until it exits, and stops it with SIGKILL if cleanup runs first", async () => {
    let finish: ExecFileCallback | undefined;
    const child = { kill: vi.fn() };
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, cb: ExecFileCallback) => {
      finish = cb;
      return child;
    }) as unknown as typeof execFile);
    const { stops, untrack } = captureTracking();

    const pending = cfEnvDirect("my-app");

    expect(stops).toHaveLength(1);
    stops[0]?.();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(untrack).not.toHaveBeenCalled();
    finish?.(null, "VCAP_SERVICES: {}", "");
    await expect(pending).resolves.toBe("VCAP_SERVICES: {}");
    expect(untrack).toHaveBeenCalledTimes(1);
  });

  it("tracks the commands that log in to a temporary CF_HOME, one at a time", async () => {
    const running: ExecFileCallback[] = [];
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, cb: ExecFileCallback) => {
      running.push(cb);
      return { kill: vi.fn() };
    }) as unknown as typeof execFile);
    const { stops, untrack } = captureTracking();

    const pending = withCfSession(async (ctx) => {
      await cfAuth("user@example.com", "secret-password", ctx);
    });

    await vi.waitFor(() => {
      expect(running).toHaveLength(1);
    });
    expect(stops).toHaveLength(1);
    running[0]?.(null, "OK\n", "");
    await expect(pending).resolves.toBeUndefined();
    expect(untrack).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed command's output on its error, as the retry policy and messages read it", async () => {
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, cb: ExecFileCallback) => {
      cb(Object.assign(new Error("Command failed: cf env my-app"), { code: 1 }), "", "App my-app not found\n");
      return { kill: vi.fn() };
    }) as unknown as typeof execFile);
    const { untrack } = captureTracking();

    const error: unknown = await withCfSession(async (ctx) => await cfEnv("my-app", ctx)).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toBe("cf env my-app failed: App my-app not found");
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(untrack).toHaveBeenCalledTimes(1);
  });

  it("stops tracking a cf command that could not even be started", async () => {
    vi.mocked(execFile).mockImplementation(() => {
      throw new TypeError("The \"file\" argument must be of type string");
    });
    const { untrack } = captureTracking();

    await expect(cfEnvDirect("my-app")).rejects.toThrow("argument must be of type string");
    expect(untrack).toHaveBeenCalledTimes(1);
  });
});

describe("a cf CLI that cannot be found", () => {
  const NOT_ON_PATH =
    "The cf CLI was not found on PATH. Install the Cloud Foundry CLI, or add the folder that holds cf to PATH.";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CF_HANA_CF_BIN", undefined);
    // What execFile reports when the executable does not exist.
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, cb: ExecFileCallback) => {
      cb(Object.assign(new Error("spawn cf ENOENT"), { code: "ENOENT", errno: -2, syscall: "spawn cf", path: "cf" }));
      return { kill: vi.fn() };
    }) as unknown as typeof execFile);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is reported as such, not as a missing CF target", async () => {
    await expect(readCurrentCfTarget()).rejects.toMatchObject({ code: "CONFIG", message: NOT_ON_PATH });
  });

  it.each<[string, () => Promise<unknown>]>([
    ["cf env (current target)", async () => await cfEnvDirect("my-app")],
    ["cf apps (current target)", async () => await cfAppsDirect()],
    ["cf apps (current target, bounded)", async () => await cfAppsDirect(5_000)],
    [
      "cf api",
      async () => {
        await withCfSession(async (ctx) => {
          await cfApi("https://api.cf.eu10.hana.ondemand.com", ctx);
        });
      },
    ],
    [
      "cf auth",
      async () => {
        await withCfSession(async (ctx) => {
          await cfAuth("user@example.com", "secret-password", ctx);
        });
      },
    ],
    [
      "cf target",
      async () => {
        await withCfSession(async (ctx) => {
          await cfTargetSpace("org", "space", ctx);
        });
      },
    ],
    ["cf env", async () => await withCfSession(async (ctx) => await cfEnv("my-app", ctx))],
    ["cf apps", async () => await withCfSession(async (ctx) => await cfApps(ctx, 5_000))],
  ])("is reported for %s, without retrying", async (_label, run) => {
    await expect(run()).rejects.toMatchObject({ code: "CONFIG", message: NOT_ON_PATH });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it("names the executable CF_HANA_CF_BIN points to", async () => {
    vi.stubEnv("CF_HANA_CF_BIN", "/opt/cf/bin/cf");

    await expect(cfEnvDirect("my-app")).rejects.toMatchObject({
      code: "CONFIG",
      message: "The cf CLI set in CF_HANA_CF_BIN was not found: /opt/cf/bin/cf",
    });
  });
});

describe("extractCfEnvApplicationIdentity", () => {
  it("parses the application identity from cf env output", () => {
    const stdout = `VCAP_SERVICES: {}
VCAP_APPLICATION: {
  "application_name": "app-demo",
  "cf_api": "https://api.cf.eu10-005.hana.ondemand.com/",
  "organization_name": "example-org",
  "space_name": "space-demo"
}
User-Provided:
(empty)`;

    expect(extractCfEnvApplicationIdentity(stdout)).toEqual({
      appName: "app-demo",
      apiEndpoint: "https://api.cf.eu10-005.hana.ondemand.com",
      orgName: "example-org",
      spaceName: "space-demo",
    });
  });

  it.each([
    "application_name",
    "cf_api",
    "organization_name",
    "space_name",
  ])("rejects a missing %s identity field", (missingField) => {
    const identity = Object.fromEntries(
      Object.entries({
        application_name: "app-demo",
        cf_api: "https://api.cf.eu10-005.hana.ondemand.com",
        organization_name: "example-org",
        space_name: "space-demo",
      }).filter(([field]) => field !== missingField),
    );
    const stdout = `VCAP_SERVICES: {}\nVCAP_APPLICATION: ${JSON.stringify(identity)}`;

    expect(() => extractCfEnvApplicationIdentity(stdout)).toThrow(missingField);
  });

  it("rejects malformed VCAP_APPLICATION JSON", () => {
    expect(() =>
      extractCfEnvApplicationIdentity(
        "VCAP_SERVICES: {}\nVCAP_APPLICATION: {\"application_name\":\"app-demo\"",
      ),
    ).toThrow(/Malformed VCAP_APPLICATION JSON/);
  });
});

describe("resolveCfBin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to the plain cf binary with no argument prefix", () => {
    vi.stubEnv("CF_HANA_CF_BIN", undefined);
    expect(resolveCfBin()).toEqual({ bin: "cf", argsPrefix: [] });
  });

  it("uses the current Node executable to run a .js/.mjs cf shim, with the shim as the first argument", () => {
    vi.stubEnv("CF_HANA_CF_BIN", "/path/to/fake-cf.mjs");
    expect(resolveCfBin()).toEqual({
      bin: process.execPath,
      argsPrefix: ["/path/to/fake-cf.mjs"],
    });
  });

  it("uses a custom non-JS binary path directly", () => {
    vi.stubEnv("CF_HANA_CF_BIN", "/usr/local/bin/cf8");
    expect(resolveCfBin()).toEqual({ bin: "/usr/local/bin/cf8", argsPrefix: [] });
  });
});

describe("parseCfAppsOutput", () => {
  it("parses name and requested state from a realistic cf apps table", () => {
    const stdout = `Getting apps in org my-org / space my-space as user@example.com...

name          requested state   processes           routes
app-a         started            web:1/1             app-a.cf.example.com
app-b         stopped            web:0/1             app-b.cf.example.com
`;
    expect(parseCfAppsOutput(stdout)).toEqual([
      { name: "app-a", state: "started" },
      { name: "app-b", state: "stopped" },
    ]);
  });

  it("tolerates a trailing blank line and extra whitespace", () => {
    const stdout = "name    requested state\n\n  app-a    started  \n\n";
    expect(parseCfAppsOutput(stdout)).toEqual([{ name: "app-a", state: "started" }]);
  });

  it("returns an empty list when no recognizable header is present", () => {
    expect(parseCfAppsOutput("No apps found\n")).toEqual([]);
  });
});
