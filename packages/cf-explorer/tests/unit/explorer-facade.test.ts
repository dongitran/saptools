import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LifecycleOptions, LifecycleResult } from "../../src/core/types.js";
import { createExplorer } from "../../src/discovery/api.js";
import type { RemoteExecutionInput, RemoteExecutionResult } from "../../src/discovery/runner.js";

const mocks = vi.hoisted(() => ({
  executeRemoteScript: vi.fn<(input: RemoteExecutionInput) => Promise<RemoteExecutionResult>>(),
  sshStatus: vi.fn<(options: LifecycleOptions) => Promise<LifecycleResult>>(),
  enableSsh: vi.fn<(options: LifecycleOptions) => Promise<LifecycleResult>>(),
  restartApp: vi.fn<(options: LifecycleOptions) => Promise<LifecycleResult>>(),
  prepareSsh: vi.fn<(options: LifecycleOptions) => Promise<LifecycleResult>>(),
}));

vi.mock("../../src/discovery/runner.js", () => ({
  executeRemoteScript: mocks.executeRemoteScript,
  withPreparedCfSession: async (
    _target: unknown,
    _runtime: unknown,
    work: (context: { readonly cfHomeDir: string }) => Promise<unknown>,
  ): Promise<unknown> => await work({ cfHomeDir: "/tmp/cf-home" }),
}));

vi.mock("../../src/cf/lifecycle.js", () => ({
  sshStatus: mocks.sshStatus,
  enableSsh: mocks.enableSsh,
  restartApp: mocks.restartApp,
  prepareSsh: mocks.prepareSsh,
}));

const rawTarget = { region: " ap10 ", org: " org ", space: " dev ", app: " demo-app " } as const;
const target = { region: "ap10", org: "org", space: "dev", app: "demo-app" } as const;
const discoveryRows = [
  "CFX\tROOT\t/workspace/app",
  "CFX\tLS\tfile\ta.js\t/workspace/app/a.js",
  "CFX\tFIND\tfile\t/workspace/app/a.js",
  "CFX\tGREP\t/workspace/app/a.js\t3\tneedle",
  "CFX\tLINE\t3\tconst needle = true;",
  "",
].join("\n");

function lifecycleResult(options: LifecycleOptions, status: string): LifecycleResult {
  return {
    meta: { target: options.target, process: options.process ?? "web", durationMs: 0, truncated: false },
    changed: status !== "enabled",
    status,
    message: `${status} for ${options.target.app}`,
  };
}

describe("explorer facade", () => {
  beforeEach(() => {
    mocks.executeRemoteScript.mockResolvedValue({ stdout: discoveryRows, durationMs: 2, truncated: false });
    mocks.sshStatus.mockImplementation(async (options) => lifecycleResult(options, "enabled"));
    mocks.enableSsh.mockImplementation(async (options) => lifecycleResult(options, "enabled-now"));
    mocks.restartApp.mockImplementation(async (options) => lifecycleResult(options, "restarted"));
    mocks.prepareSsh.mockImplementation(async (options) => lifecycleResult(options, "prepared"));
  });

  it("runs discovery methods with the explorer's default process, normalized target, and runtime", async () => {
    const runtime = { homeDir: "/tmp/cf-explorer-facade-home", timeoutMs: 4321 };
    const explorer = await createExplorer({ target: rawTarget, process: "worker", ...runtime });

    const ls = await explorer.ls({ path: "/workspace/app" });
    const find = await explorer.find({ root: "/workspace/app", name: "a.js" });
    const grep = await explorer.grep({ root: "/workspace/app", text: "needle" });
    const view = await explorer.view({ file: "/workspace/app/a.js", line: 3 });
    const inspect = await explorer.inspectCandidates({ text: "needle" });

    expect(ls.entries).toEqual([{ instance: 0, kind: "file", name: "a.js", path: "/workspace/app/a.js" }]);
    expect(find.matches).toEqual([{ instance: 0, kind: "file", path: "/workspace/app/a.js" }]);
    expect(grep.matches).toEqual([{ instance: 0, path: "/workspace/app/a.js", line: 3 }]);
    expect(view.lines).toEqual([{ line: 3, text: "const needle = true;" }]);
    expect(inspect.suggestedBreakpoints).toMatchObject([{ bp: "/workspace/app/a.js", line: 3 }]);
    for (const meta of [ls.meta, find.meta, grep.meta, view.meta, inspect.meta]) {
      expect(meta).toEqual({ target, process: "worker", instance: 0, durationMs: 2, truncated: false });
    }
    expect(mocks.executeRemoteScript).toHaveBeenCalledTimes(5);
    for (const [input] of mocks.executeRemoteScript.mock.calls) {
      expect(input).toMatchObject({ target, processName: "worker", instance: 0, runtime });
    }
  });

  it("runs lifecycle methods with the explorer's default process, normalized target, and runtime", async () => {
    const runtime = { homeDir: "/tmp/cf-explorer-facade-home", maxBytes: 2048 };
    const explorer = await createExplorer({ target: rawTarget, process: "worker", ...runtime });

    await expect(explorer.sshStatus()).resolves.toMatchObject({ status: "enabled", meta: { process: "worker" } });
    await expect(explorer.enableSsh({ confirmImpact: true })).resolves.toMatchObject({ status: "enabled-now" });
    await expect(explorer.restartApp({ confirmImpact: true })).resolves.toMatchObject({ status: "restarted" });
    await expect(explorer.prepareSsh({ confirmImpact: true })).resolves.toMatchObject({ status: "prepared" });

    expect(mocks.sshStatus).toHaveBeenCalledWith({ process: "worker", target, runtime });
    expect(mocks.enableSsh).toHaveBeenCalledWith({ confirmImpact: true, process: "worker", target, runtime });
    expect(mocks.restartApp).toHaveBeenCalledWith({ confirmImpact: true, process: "worker", target, runtime });
    expect(mocks.prepareSsh).toHaveBeenCalledWith({ confirmImpact: true, process: "worker", target, runtime });
  });

  it("lets a per-call process override the explorer default", async () => {
    const explorer = await createExplorer({ target: rawTarget, process: "worker" });

    await expect(explorer.ls({ path: "/workspace/app", process: "web" }))
      .resolves.toMatchObject({ meta: { process: "web" } });
    await expect(explorer.sshStatus({ process: "web" }))
      .resolves.toMatchObject({ meta: { process: "web" } });

    expect(mocks.executeRemoteScript).toHaveBeenCalledWith(expect.objectContaining({ processName: "web" }));
    expect(mocks.sshStatus).toHaveBeenCalledWith({ process: "web", target, runtime: {} });
  });
});
