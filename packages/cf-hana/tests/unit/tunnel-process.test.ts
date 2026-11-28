import { spawn as spawnChild } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { access, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as cf from "../../src/cf.js";
import { CfHanaError, CredentialsNotFoundError } from "../../src/errors.js";
import {
  allocateLocalPort,
  isRecordedTunnelProcess,
  isTunnelCommandLine,
  killTunnelProcess,
  processArguments,
  probeLocalPort,
  spawnTunnel,
  withScopedCfSession,
} from "../../src/tunnel/process.js";
import type {
  SpawnTunnelProcessFn,
  StderrCapture,
  TunnelChildProcess,
} from "../../src/tunnel/process.js";

class FakeChild extends EventEmitter implements TunnelChildProcess {
  unrefCalled = false;
  constructor(readonly pid: number | undefined) {
    super();
  }
  unref(): void {
    this.unrefCalled = true;
  }
}

interface FakeSpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

function fakeSpawnProcess(child: TunnelChildProcess): {
  readonly spawnProcess: SpawnTunnelProcessFn;
  readonly calls: FakeSpawnCall[];
} {
  const calls: FakeSpawnCall[] = [];
  const spawnProcess: SpawnTunnelProcessFn = (command, args, options) => {
    calls.push({ command, args: [...args], env: options.env });
    return child;
  };
  return { spawnProcess, calls };
}

const BASE_PARAMS = {
  cfHome: undefined,
  app: "target-app",
  hanaHost: "hana.example.internal",
  hanaPort: 443,
  keepaliveSeconds: 1200,
  candidateTimeoutMs: 15_000,
};

describe("allocateLocalPort", () => {
  it("returns a bindable local port", async () => {
    const port = await allocateLocalPort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
  });
});

const TUNNEL_HOST = "hana.example.internal";
const IDLE_SCRIPT = "setTimeout(() => undefined, 10000)";

/** A real, idle process whose arguments look like `args`; libuv returns only once it has exec'd. */
function spawnIdleProcess(args: readonly string[]): ChildProcess {
  return spawnChild(process.execPath, ["-e", IDLE_SCRIPT, ...args], { stdio: "ignore" });
}

describe("isRecordedTunnelProcess", () => {
  it("recognizes a running cf ssh forward by its local port and host and rejects anything else", () => {
    const child = spawnIdleProcess(["ssh", "target-app", "-L", `45678:${TUNNEL_HOST}:443`]);
    try {
      const pid = child.pid ?? -1;
      expect(isRecordedTunnelProcess(pid, 45_678, TUNNEL_HOST)).toBe(true);
      expect(isRecordedTunnelProcess(pid, 45_679, TUNNEL_HOST)).toBe(false);
      expect(isRecordedTunnelProcess(pid, 45_678, "other.example.internal")).toBe(false);
      expect(isRecordedTunnelProcess(process.pid, 45_678, TUNNEL_HOST)).toBe(false);
      expect(isRecordedTunnelProcess(2_147_483_646, 45_678, TUNNEL_HOST)).toBe(false);
    } finally {
      child.kill();
    }
  });

  it("rejects a process that forwards the recorded local port to some other host", () => {
    const decoy = spawnIdleProcess(["ssh", "-L", "47124:some-other-db:5432", "bastion"]);
    try {
      expect(isRecordedTunnelProcess(decoy.pid ?? -1, 47_124, TUNNEL_HOST)).toBe(false);
    } finally {
      decoy.kill();
    }
  });

  it("recognizes a forward whose -L spec is attached to the flag", () => {
    const child = spawnIdleProcess(["ssh", "target-app", `-L45678:${TUNNEL_HOST}:443`]);
    try {
      expect(isRecordedTunnelProcess(child.pid ?? -1, 45_678, TUNNEL_HOST)).toBe(true);
    } finally {
      child.kill();
    }
  });

  it.runIf(process.platform === "linux")(
    "does not take an ssh inside a longer argument for the ssh argument",
    () => {
      const decoy = spawnIdleProcess(["run ssh here", "-L", `45678:${TUNNEL_HOST}:443`]);
      try {
        expect(isRecordedTunnelProcess(decoy.pid ?? -1, 45_678, TUNNEL_HOST)).toBe(false);
      } finally {
        decoy.kill();
      }
    },
  );
});

describe("isTunnelCommandLine", () => {
  it("accepts the forward's own arguments, with the -L spec separate or attached", () => {
    const separate = ["cf", "ssh", "target-app", "-L", `45678:${TUNNEL_HOST}:443`, "-c", "sleep 1200"];
    const attached = ["cf", "ssh", "target-app", `-L45678:${TUNNEL_HOST}:443`];

    expect(isTunnelCommandLine(separate, 45_678, TUNNEL_HOST)).toBe(true);
    expect(isTunnelCommandLine(attached, 45_678, TUNNEL_HOST)).toBe(true);
  });

  it("rejects a forward to another host, even one whose name starts with the recorded host", () => {
    const decoy = ["node", "decoy.js", "ssh", "-L", "47124:some-other-db:5432", "bastion"];
    const lookalike = ["cf", "ssh", "app", "-L", `47124:${TUNNEL_HOST}.attacker.example:443`];

    expect(isTunnelCommandLine(decoy, 47_124, TUNNEL_HOST)).toBe(false);
    expect(isTunnelCommandLine(lookalike, 47_124, TUNNEL_HOST)).toBe(false);
  });

  it("rejects another local port, a missing spec, and arguments without an ssh argument", () => {
    expect(isTunnelCommandLine(["cf", "ssh", "app", "-L", `145678:${TUNNEL_HOST}:443`], 45_678, TUNNEL_HOST)).toBe(
      false,
    );
    expect(isTunnelCommandLine(["cf", "ssh", "app", "-L"], 45_678, TUNNEL_HOST)).toBe(false);
    expect(
      isTunnelCommandLine(["node", "-e", "run ssh here", "-L", `45678:${TUNNEL_HOST}:443`], 45_678, TUNNEL_HOST),
    ).toBe(false);
  });
});

describe("processArguments", () => {
  it.runIf(process.platform === "linux")(
    "reads a Linux process's arguments from /proc, keeping an argument with spaces whole",
    () => {
      const child = spawnIdleProcess(["run ssh here", "-L", `45678:${TUNNEL_HOST}:443`]);
      try {
        expect(processArguments(child.pid ?? -1)).toEqual([
          process.execPath,
          "-e",
          IDLE_SCRIPT,
          "run ssh here",
          "-L",
          `45678:${TUNNEL_HOST}:443`,
        ]);
      } finally {
        child.kill();
      }
    },
  );

  it("asks ps for the whole command line where there is no /proc, and splits it at spaces", () => {
    const calls: { readonly file: string; readonly args: readonly string[] }[] = [];
    const run = (file: string, args: readonly string[]): string => {
      calls.push({ file, args });
      return `/usr/local/bin/cf ssh target-app -L 45678:${TUNNEL_HOST}:443 -c sleep 1200\n`;
    };
    const noProcfs = (): string => {
      throw new Error("ENOENT: no such file or directory");
    };

    expect(processArguments(4242, "darwin", run, noProcfs)).toEqual([
      "/usr/local/bin/cf",
      "ssh",
      "target-app",
      "-L",
      `45678:${TUNNEL_HOST}:443`,
      "-c",
      "sleep",
      "1200",
    ]);
    expect(calls).toEqual([{ file: "ps", args: ["-ww", "-p", "4242", "-o", "command="] }]);
  });

  it("asks Windows for the command line through Win32_Process and splits it at unquoted spaces", () => {
    const calls: { readonly file: string; readonly args: readonly string[] }[] = [];
    const run = (file: string, args: readonly string[]): string => {
      calls.push({ file, args });
      return `"C:\\Program Files\\CF\\cf.exe" ssh target-app -L 45678:${TUNNEL_HOST}:443 -c "sleep 1200"\r\n`;
    };

    expect(processArguments(4242, "win32", run)).toEqual([
      "C:\\Program Files\\CF\\cf.exe",
      "ssh",
      "target-app",
      "-L",
      `45678:${TUNNEL_HOST}:443`,
      "-c",
      "sleep 1200",
    ]);
    expect(calls[0]?.file).toBe("powershell.exe");
    expect(calls[0]?.args.at(-1)).toBe("(Get-CimInstance Win32_Process -Filter 'ProcessId=4242').CommandLine");
  });

  it("reports no arguments when Windows or ps has no such process", () => {
    const noProcfs = (): string => {
      throw new Error("ENOENT: no such file or directory");
    };

    expect(processArguments(4242, "win32", () => "\r\n")).toBeUndefined();
    expect(
      processArguments(4242, "win32", () => {
        throw new Error("powershell missing");
      }),
    ).toBeUndefined();
    expect(processArguments(4242, "darwin", () => "\n", noProcfs)).toBeUndefined();
    expect(
      processArguments(4242, "darwin", () => {
        throw new Error("ps: no such process");
      }, noProcfs),
    ).toBeUndefined();
  });

  it("never reads anything for a pid that is not a positive integer", () => {
    const run = vi.fn(() => "cf ssh app -L 1:h:443");
    const readProcFile = vi.fn(() => "cf\0ssh\0");

    expect(processArguments(0, "win32", run)).toBeUndefined();
    expect(processArguments(-1, "linux", run, readProcFile)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(readProcFile).not.toHaveBeenCalled();
  });
});

describe("probeLocalPort", () => {
  it("resolves true once a listener is bound and false once it is closed", async () => {
    const port = await allocateLocalPort();
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(port, "127.0.0.1", resolve);
    });
    await expect(probeLocalPort(port)).resolves.toBe(true);
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await expect(probeLocalPort(port)).resolves.toBe(false);
  });
});

describe("spawnTunnel", () => {
  it("spawns cf ssh with a local forward and detached/ignored stdio", async () => {
    const child = new FakeChild(4242);
    const { spawnProcess, calls } = fakeSpawnProcess(child);
    const resultPromise = spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      { spawnProcess, probePort: () => Promise.resolve(true) },
    );

    const result = await resultPromise;
    expect(result?.pid).toBe(4242);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.slice(0, 2)).toEqual(["ssh", "target-app"]);
    expect(calls[0]?.args[2]).toBe("-L");
    expect(calls[0]?.args[3]).toMatch(/^\d+:hana\.example\.internal:443$/);
    expect(calls[0]?.args.slice(4)).toEqual(["-c", "sleep 1200"]);
  });

  it("keeps the SAP credentials out of the long-lived tunnel process environment", async () => {
    vi.stubEnv("SAP_EMAIL", "user@example.com");
    vi.stubEnv("SAP_PASSWORD", "secret-value");
    try {
      const child = new FakeChild(4242);
      const { spawnProcess, calls } = fakeSpawnProcess(child);

      await spawnTunnel(
        { ...BASE_PARAMS, cfHome: "/tmp/scoped-cf-home", deadline: Date.now() + 10_000 },
        { spawnProcess, probePort: () => Promise.resolve(true) },
      );

      expect(calls[0]?.env).not.toHaveProperty("SAP_EMAIL");
      expect(calls[0]?.env).not.toHaveProperty("SAP_PASSWORD");
      expect(calls[0]?.env["CF_HOME"]).toBe("/tmp/scoped-cf-home");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps unrelated secrets out of the long-lived tunnel process, but what cf ssh needs in", async () => {
    const secrets = {
      GITHUB_TOKEN: "ghp-value",
      NPM_TOKEN: "npm-value",
      OPENAI_API_KEY: "api-key-value",
      AWS_SECRET_ACCESS_KEY: "aws-value",
      CF_USERNAME: "user@example.com",
      CF_PASSWORD: "cf-password-value",
    };
    const needed = {
      PATH: "/usr/local/bin:/usr/bin",
      CF_TRACE: "false",
      HTTPS_PROXY: "http://proxy.example.internal:8080",
      SSL_CERT_FILE: "/etc/ssl/certs/ca.pem",
      LANG: "en_US.UTF-8",
    };
    for (const [name, value] of Object.entries({ ...secrets, ...needed })) {
      vi.stubEnv(name, value);
    }
    try {
      const child = new FakeChild(4242);
      const { spawnProcess, calls } = fakeSpawnProcess(child);

      await spawnTunnel(
        { ...BASE_PARAMS, cfHome: "/tmp/scoped-cf-home", deadline: Date.now() + 10_000 },
        { spawnProcess, probePort: () => Promise.resolve(true) },
      );

      const env = calls[0]?.env ?? {};
      for (const name of Object.keys(secrets)) {
        expect(env).not.toHaveProperty(name);
      }
      expect(env).toMatchObject({ ...needed, CF_HOME: "/tmp/scoped-cf-home" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a ready forward tracked for interrupts until the caller releases it", async () => {
    const child = new FakeChild(4242);
    const kill = vi.fn();
    Object.assign(child, { kill });
    const { spawnProcess } = fakeSpawnProcess(child);
    const stops: (() => void)[] = [];
    let releases = 0;
    const trackProcess = (stop: () => void): (() => void) => {
      stops.push(stop);
      return () => {
        releases += 1;
      };
    };

    const result = await spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      { spawnProcess, probePort: () => Promise.resolve(true), trackProcess },
    );

    expect(stops).toHaveLength(1);
    expect(releases).toBe(0);
    stops[0]?.();
    expect(kill).toHaveBeenCalledWith("SIGTERM");
    result?.release();
    expect(releases).toBe(1);
  });

  it("stops tracking a forward that never became ready", async () => {
    const child = new FakeChild(4242);
    const { spawnProcess } = fakeSpawnProcess(child);
    let releases = 0;
    const trackProcess = (): (() => void) => () => {
      releases += 1;
    };

    const result = await spawnTunnel(
      { ...BASE_PARAMS, candidateTimeoutMs: 50, deadline: Date.now() + 50 },
      { spawnProcess, probePort: () => Promise.resolve(false), killProcess: vi.fn(), trackProcess },
    );

    expect(result).toBeUndefined();
    expect(releases).toBe(1);
  });

  it("unrefs the child once the tunnel is confirmed ready", async () => {
    const child = new FakeChild(4242);
    const { spawnProcess } = fakeSpawnProcess(child);
    await spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      { spawnProcess, probePort: () => Promise.resolve(true) },
    );
    expect(child.unrefCalled).toBe(true);
  });

  it("resolves undefined without crashing when the binary cannot be spawned (ENOENT)", async () => {
    const child = new FakeChild(undefined);
    const killProcess = vi.fn();
    // Scheduled from inside the mock itself (not at the top level of the
    // test) so it is guaranteed to fire after spawnTunnel's synchronous
    // listener attachment, regardless of how many other async hops (real stderr-
    // capture filesystem I/O, allocatePort, ...) precede the spawn call.
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      queueMicrotask(() => {
        child.emit("error", Object.assign(new Error("spawn cf ENOENT"), { code: "ENOENT" }));
      });
      return child;
    };
    const resultPromise = spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      {
        spawnProcess,
        probePort: () => Promise.resolve(false),
        killProcess,
        allocatePort: () => Promise.resolve(39_001),
      },
    );

    await expect(resultPromise).resolves.toBeUndefined();
  });

  it("never signals a forward that has already exited, whose pid may belong to another process by now", async () => {
    const child = new FakeChild(4242);
    const killProcess = vi.fn();
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };

    await expect(
      spawnTunnel(
        { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
        { spawnProcess, probePort: () => Promise.resolve(false), killProcess, allocatePort: () => Promise.resolve(39_012) },
      ),
    ).resolves.toBeUndefined();
    expect(killProcess).not.toHaveBeenCalled();
  });

  it("resolves undefined when the process exits before the port opens", async () => {
    const child = new FakeChild(4242);
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };
    const resultPromise = spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      {
        spawnProcess,
        probePort: () => Promise.resolve(false),
        allocatePort: () => Promise.resolve(39_002),
      },
    );

    await expect(resultPromise).resolves.toBeUndefined();
  });

  it("rejects a non-positive-integer keepalive before attempting to spawn", async () => {
    const child = new FakeChild(4242);
    const { spawnProcess, calls } = fakeSpawnProcess(child);
    await expect(
      spawnTunnel(
        { ...BASE_PARAMS, keepaliveSeconds: 0, deadline: Date.now() + 10_000 },
        { spawnProcess },
      ),
    ).rejects.toBeInstanceOf(CfHanaError);
    expect(calls).toHaveLength(0);
  });

  it("returns undefined immediately, without spawning, once the shared deadline has already passed", async () => {
    const child = new FakeChild(4242);
    const { spawnProcess, calls } = fakeSpawnProcess(child);
    const onSpawn = vi.fn();
    const result = await spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() - 1 },
      { spawnProcess, onSpawn },
    );
    expect(result).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it("reports each forward it starts, also one that then fails to become ready", async () => {
    const onSpawn = vi.fn();
    const spawnProcess: SpawnTunnelProcessFn = () => {
      const child = new FakeChild(4242);
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };

    const result = await spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      { spawnProcess, probePort: () => Promise.resolve(false), allocatePort: () => Promise.resolve(39_005), onSpawn },
    );

    expect(result).toBeUndefined();
    expect(onSpawn).toHaveBeenCalledTimes(1);
  });

  describe("with fake timers", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("gives up at the remaining shared deadline, not the (larger) per-candidate ceiling", async () => {
      const child = new FakeChild(4242);
      const { spawnProcess } = fakeSpawnProcess(child);
      const killProcess = vi.fn();
      const start = Date.now();
      const resultPromise = spawnTunnel(
        {
          ...BASE_PARAMS,
          candidateTimeoutMs: 100_000,
          deadline: start + 5_000,
        },
        {
          spawnProcess,
          probePort: () => Promise.resolve(false),
          killProcess,
          allocatePort: () => Promise.resolve(39_003),
          // Real mkdtemp+open filesystem I/O does not resolve on fake-timer
          // ticks; a no-I/O stand-in keeps this test's timing fake-timer-only.
          openStderrCapture: () => Promise.resolve(undefined),
        },
      );

      await vi.advanceTimersByTimeAsync(4_999);
      expect(killProcess).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      await expect(resultPromise).resolves.toBeUndefined();
      expect(killProcess).toHaveBeenCalledWith(4242);
    });

    it("gives up at the per-candidate ceiling when it is tighter than the shared deadline", async () => {
      const child = new FakeChild(4242);
      const { spawnProcess } = fakeSpawnProcess(child);
      const start = Date.now();
      const resultPromise = spawnTunnel(
        {
          ...BASE_PARAMS,
          candidateTimeoutMs: 3_000,
          deadline: start + 100_000,
        },
        {
          spawnProcess,
          probePort: () => Promise.resolve(false),
          allocatePort: () => Promise.resolve(39_004),
          openStderrCapture: () => Promise.resolve(undefined),
        },
      );

      await vi.advanceTimersByTimeAsync(2_999);
      let settled = false;
      void resultPromise.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(2);
      await expect(resultPromise).resolves.toBeUndefined();
    });
  });
});

describe("spawnTunnel - stderr diagnostic capture", () => {
  it("reports the spawned process's real stderr tail via onFailureDiagnostic when the tunnel fails to become ready", async () => {
    const child = new FakeChild(4242);
    const onFailureDiagnostic = vi.fn();
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args, options) => {
      // A real fd, backed by a real temp file - write to it exactly like a
      // real cf ssh process's stderr would, then fail like a denied app.
      const { stdio } = options;
      if (Array.isArray(stdio) && typeof stdio[2] === "number") {
        writeSync(stdio[2], "You are not authorized to perform the requested action\n");
      }
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };

    const result = await spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      { spawnProcess, probePort: () => Promise.resolve(false), onFailureDiagnostic },
    );

    expect(result).toBeUndefined();
    expect(onFailureDiagnostic).toHaveBeenCalledTimes(1);
    expect(onFailureDiagnostic.mock.calls[0]?.[0]).toContain(
      "not authorized to perform the requested action",
    );
  });

  it("still cleans up the capture and resolves undefined even when onFailureDiagnostic itself throws", async () => {
    const child = new FakeChild(4242);
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };
    const dir = await mkdtemp(join(tmpdir(), "cf-hana-process-diag-"));
    const path = join(dir, "stderr.log");
    await writeFile(path, "a consumer callback should not be able to hide this\n");
    let closeCalled = false;
    const openStderrCapture = (): Promise<StderrCapture | undefined> =>
      Promise.resolve({
        path,
        fd: -1,
        close: () => {
          closeCalled = true;
          return Promise.resolve();
        },
      });
    const onFailureDiagnostic = (): void => {
      throw new Error("consumer callback blew up");
    };

    const result = await spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      {
        spawnProcess,
        probePort: () => Promise.resolve(false),
        allocatePort: () => Promise.resolve(39_888),
        openStderrCapture,
        onFailureDiagnostic,
      },
    );

    expect(result).toBeUndefined();
    expect(closeCalled).toBe(true);
  });

  it("does not call onFailureDiagnostic when the candidate succeeds", async () => {
    const child = new FakeChild(4242);
    const onFailureDiagnostic = vi.fn();
    const { spawnProcess } = fakeSpawnProcess(child);

    await spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      { spawnProcess, probePort: () => Promise.resolve(true), onFailureDiagnostic },
    );

    expect(onFailureDiagnostic).not.toHaveBeenCalled();
  });

  it("does not call onFailureDiagnostic when the failed candidate wrote nothing to stderr", async () => {
    const child = new FakeChild(4242);
    const onFailureDiagnostic = vi.fn();
    const spawnProcess: SpawnTunnelProcessFn = (_command, _args) => {
      queueMicrotask(() => {
        child.emit("exit", 1);
      });
      return child;
    };
    const resultPromise = spawnTunnel(
      { ...BASE_PARAMS, deadline: Date.now() + 10_000 },
      {
        spawnProcess,
        probePort: () => Promise.resolve(false),
        allocatePort: () => Promise.resolve(39_777),
        onFailureDiagnostic,
      },
    );

    await resultPromise;
    expect(onFailureDiagnostic).not.toHaveBeenCalled();
  });
});

describe("killTunnelProcess", () => {
  it("does not throw for a pid that no longer exists", () => {
    expect(() => {
      killTunnelProcess(999_999_999);
    }).not.toThrow();
  });

  it("does nothing for an undefined pid", () => {
    expect(() => {
      killTunnelProcess(undefined);
    }).not.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "also ends a stopped tunnel process, which acts on SIGTERM only once it runs again",
    async () => {
      const child = spawnIdleProcess(["ssh", "target-app", "-L", `45678:${TUNNEL_HOST}:443`]);
      const exited = new Promise<string>((resolve) => {
        child.once("exit", (_code, signal) => {
          resolve(signal ?? "no signal");
        });
      });
      const stillRunning = new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve("still running");
        }, 2_000).unref();
      });
      try {
        process.kill(child.pid ?? -1, "SIGSTOP");

        killTunnelProcess(child.pid);

        await expect(Promise.race([exited, stillRunning])).resolves.toBe("SIGTERM");
      } finally {
        child.kill("SIGKILL");
      }
    },
  );
});

const AMBIENT_TARGET = {
  apiEndpoint: "https://api.cf.eu10.hana.ondemand.com",
  orgName: "example-org",
  spaceName: "space-demo",
};

describe("withScopedCfSession", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs work directly against the ambient environment for an ambient selector", async () => {
    const cfApi = vi.spyOn(cf, "cfApi");
    const work = vi.fn().mockResolvedValue("done");

    const result = await withScopedCfSession("ambient", AMBIENT_TARGET, undefined, work);

    expect(result).toBe("done");
    expect(work).toHaveBeenCalledWith();
    expect(cfApi).not.toHaveBeenCalled();
  });

  it("throws when an explicit selector has no SAP credentials to authenticate a session with", async () => {
    const work = vi.fn();
    await expect(
      withScopedCfSession("explicit", AMBIENT_TARGET, undefined, work),
    ).rejects.toBeInstanceOf(CredentialsNotFoundError);
    expect(work).not.toHaveBeenCalled();
  });

  it("authenticates a fresh CF_HOME and defers cleanup until work settles, for an explicit selector", async () => {
    const cfApiSpy = vi.spyOn(cf, "cfApi").mockResolvedValue(undefined);
    const cfAuthSpy = vi.spyOn(cf, "cfAuth").mockResolvedValue(undefined);
    const cfTargetSpaceSpy = vi.spyOn(cf, "cfTargetSpace").mockResolvedValue(undefined);
    let capturedCfHome: string | undefined;
    let releaseWork: (() => void) | undefined;
    const workGate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });

    const sessionPromise = withScopedCfSession(
      "explicit",
      AMBIENT_TARGET,
      { email: "user@example.com", password: "secret" },
      async (ctx) => {
        capturedCfHome = ctx?.cfHome;
        await workGate;
        return "done";
      },
    );

    await vi.waitFor(() => {
      expect(capturedCfHome).toBeDefined();
    });
    const cfHome = capturedCfHome;
    if (cfHome === undefined) {
      throw new Error("cfHome was not captured");
    }
    await expect(access(cfHome)).resolves.toBeUndefined();

    expect(cfApiSpy).toHaveBeenCalledWith(AMBIENT_TARGET.apiEndpoint, { cfHome });
    expect(cfAuthSpy).toHaveBeenCalledWith("user@example.com", "secret", { cfHome });
    expect(cfTargetSpaceSpy).toHaveBeenCalledWith(
      AMBIENT_TARGET.orgName,
      AMBIENT_TARGET.spaceName,
      { cfHome },
    );

    releaseWork?.();
    await expect(sessionPromise).resolves.toBe("done");
    await expect(access(cfHome)).rejects.toThrow();
  });

  it("still cleans up the CF_HOME when work throws", async () => {
    vi.spyOn(cf, "cfApi").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfAuth").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfTargetSpace").mockResolvedValue(undefined);
    let capturedCfHome: string | undefined;

    await expect(
      withScopedCfSession(
        "explicit",
        AMBIENT_TARGET,
        { email: "user@example.com", password: "secret" },
        async (ctx) => {
          capturedCfHome = ctx?.cfHome;
          throw new Error("establishment failed");
        },
      ),
    ).rejects.toThrow("establishment failed");

    const cfHome = capturedCfHome;
    if (cfHome === undefined) {
      throw new Error("cfHome was not captured");
    }
    await expect(access(cfHome)).rejects.toThrow();
  });
});

describe("temp dir sanity", () => {
  it("mkdtemp under the OS tmp dir works as expected (self-check for the fixture above)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-hana-process-test-"));
    await expect(access(dir)).resolves.toBeUndefined();
  });
});
