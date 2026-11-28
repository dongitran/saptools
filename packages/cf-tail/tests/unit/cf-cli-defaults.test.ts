import { EventEmitter } from "node:events";

import type * as CfLogs from "@saptools/cf-logs";
import {
  fetchRecentLogsFromTarget,
  fetchStartedAppsViaCfCli,
  persistSnapshot,
  prepareCfCliSession,
} from "@saptools/cf-logs";
import { describe, expect, it, vi } from "vitest";

import { discoverMatchingApps } from "../../src/discovery.js";
import { CfTailRuntime } from "../../src/runtime.js";
import { fetchMultiSnapshot } from "../../src/snapshot.js";

// cf-tail's own imports of the cf-logs functions that shell out to the CF CLI or write ~/.saptools are replaced;
// parsing, redaction and the log runtime stay real. CfLogsRuntime's internal defaults live inside the cf-logs
// bundle and are not affected by this mock, so the runtime tests below inject their stream functions explicitly.
vi.mock("@saptools/cf-logs", async (importOriginal) => {
  const actual = await importOriginal<typeof CfLogs>();
  return {
    ...actual,
    fetchStartedAppsViaCfCli: vi.fn(),
    prepareCfCliSession: vi.fn(),
    fetchRecentLogsFromTarget: vi.fn(),
    persistSnapshot: vi.fn(),
  };
});

const credentials = {
  email: "user@example.com",
  password: "secret",
  org: "sample-org",
  space: "sample",
} as const;

const fullSession = {
  ...credentials,
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
  region: "ap10",
  cfHomeDir: "/home/test/.cf-tail",
  command: "/opt/cf/bin/cf",
} as const;

function startedApps(...names: readonly string[]): readonly CfLogs.AppCatalogEntry[] {
  return names.map((name) => ({ name, runningInstances: 1 }));
}

function logLine(message: string): string {
  return `2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT ${message}`;
}

class FakeStreamProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
}

function fakeStreamHandle(): CfLogs.LogStreamHandle {
  const child = new FakeStreamProcess();
  return {
    process: child,
    stop: (): void => {
      child.emit("exit", 0, null);
    },
  };
}

describe("discoverMatchingApps", () => {
  it("lists started apps with every session option and returns the matching apps sorted by name", async () => {
    vi.mocked(fetchStartedAppsViaCfCli).mockResolvedValue(
      startedApps("worker", "api-orders", "api-billing", "api-canary"),
    );

    const apps = await discoverMatchingApps({
      ...fullSession,
      includeRegex: ["^api-"],
      exclude: ["api-canary"],
    });

    expect(vi.mocked(fetchStartedAppsViaCfCli).mock.calls).toStrictEqual([[{ ...fullSession }]]);
    expect(apps.map((app) => app.name)).toEqual(["api-billing", "api-orders"]);
  });

  it("sends only the credentials and target when the optional session fields are unset", async () => {
    vi.mocked(fetchStartedAppsViaCfCli).mockResolvedValue(startedApps("solo"));

    const apps = await discoverMatchingApps({ ...credentials });

    expect(vi.mocked(fetchStartedAppsViaCfCli).mock.calls).toStrictEqual([[{ ...credentials }]]);
    expect(apps).toEqual(startedApps("solo"));
  });
});

describe("fetchMultiSnapshot", () => {
  it("discovers the matching apps and snapshots each one with the given options", async () => {
    vi.mocked(fetchStartedAppsViaCfCli).mockResolvedValue(
      startedApps("web", "api-orders", "api-admin", "api-legacy", "worker"),
    );
    const prepareSession = vi.fn(async (): Promise<void> => undefined);
    const fetchLogs = vi.fn(async ({ appName }: CfLogs.FetchRecentLogsFromTargetInput): Promise<string> =>
      [logLine(`${appName} starting`), logLine(`${appName} ready with tok-9`)].join("\n"),
    );
    const persist = vi.fn(async (input: CfLogs.PersistSnapshotInput): Promise<CfLogs.LogStoreEntry> => ({
      key: input.key,
      rawText: input.rawText,
      fetchedAt: input.fetchedAt ?? "",
      updatedAt: input.fetchedAt ?? "",
      rowCount: input.rows.length,
      truncated: false,
    }));

    const result = await fetchMultiSnapshot({
      ...fullSession,
      include: ["worker"],
      includeRegex: ["^api-"],
      exclude: ["api-admin"],
      excludeRegex: ["-legacy$"],
      concurrency: 1,
      logLimit: 1,
      persist: true,
      extraSecrets: ["tok-9"],
      dependencies: { prepareSession, fetchRecentLogsFromTarget: fetchLogs, persistSnapshot: persist },
    });

    expect(vi.mocked(fetchStartedAppsViaCfCli).mock.calls).toStrictEqual([[{ ...fullSession }]]);
    expect(prepareSession.mock.calls).toStrictEqual([[{ ...fullSession }]]);
    expect(fetchLogs.mock.calls).toStrictEqual([
      [{ appName: "api-orders", cfHomeDir: fullSession.cfHomeDir, command: fullSession.command }],
      [{ appName: "worker", cfHomeDir: fullSession.cfHomeDir, command: fullSession.command }],
    ]);
    expect(result.apps.map((app) => [app.appName, app.rows.map((row) => row.message)])).toEqual([
      ["api-orders", ["api-orders ready with ***"]],
      ["worker", ["worker ready with ***"]],
    ]);
    expect(persist.mock.calls.map(([input]) => [input.key.app, input.logLimit])).toEqual([
      ["api-orders", 1],
      ["worker", 1],
    ]);
    expect(JSON.stringify(result)).not.toContain("tok-9");
    expect(JSON.stringify(persist.mock.calls)).not.toContain("tok-9");
    expect(prepareCfCliSession).not.toHaveBeenCalled();
    expect(persistSnapshot).not.toHaveBeenCalled();
  });

  it("uses cf-logs' CF CLI session and log fetch, without persisting, when nothing else is given", async () => {
    vi.mocked(fetchStartedAppsViaCfCli).mockResolvedValue(startedApps("alpha"));
    vi.mocked(prepareCfCliSession).mockResolvedValue(undefined);
    vi.mocked(fetchRecentLogsFromTarget).mockResolvedValue(logLine("ready"));

    const result = await fetchMultiSnapshot({ ...credentials });

    expect(vi.mocked(fetchStartedAppsViaCfCli).mock.calls).toStrictEqual([[{ ...credentials }]]);
    expect(vi.mocked(prepareCfCliSession).mock.calls).toStrictEqual([[{ ...credentials }]]);
    expect(vi.mocked(fetchRecentLogsFromTarget).mock.calls).toStrictEqual([[{ appName: "alpha" }]]);
    expect(result.merged.map((row) => `${row.appName}:${row.message}`)).toEqual(["alpha:ready"]);
    expect(result.errors).toEqual([]);
    expect(persistSnapshot).not.toHaveBeenCalled();
  });
});

describe("CfTailRuntime default discovery", () => {
  it("discovers apps through the CF CLI and streams the ones the app filter keeps", async () => {
    vi.mocked(fetchStartedAppsViaCfCli).mockResolvedValue(startedApps("beta", "alpha", "alpha-canary"));
    const streamedApps: string[] = [];
    const runtime = new CfTailRuntime(
      { rediscoverIntervalMs: 0 },
      {
        prepareSession: async (): Promise<void> => undefined,
        fetchRecentLogsFromTarget: async (): Promise<string> => "",
        spawnLogStreamFromTarget: ({ appName }) => {
          streamedApps.push(appName);
          return fakeStreamHandle();
        },
      },
    );
    runtime.setSession({ ...fullSession });
    runtime.setAppFilter({ excludeRegex: ["-canary$"] });

    const apps = await runtime.refreshDiscovery();
    await runtime.stop();

    expect(vi.mocked(fetchStartedAppsViaCfCli).mock.calls).toStrictEqual([[{ ...fullSession }]]);
    expect(apps.map((app) => app.name)).toEqual(["alpha", "beta"]);
    expect(streamedApps).toEqual(["alpha", "beta"]);
  });
});
