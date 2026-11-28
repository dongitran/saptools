import type { LogStoreEntry, PersistSnapshotInput } from "@saptools/cf-logs";
import { parseRecentLogs } from "@saptools/cf-logs";
import { describe, expect, it, vi } from "vitest";

import { fetchSnapshotsForApps, tagSnapshotRows } from "../../src/snapshot.js";

const sampleSession = {
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
  email: "user@example.com",
  password: "secret",
  org: "sample-org",
  space: "sample",
} as const;

function logLine(second: number, message: string): string {
  return `2026-04-12T09:14:${second.toString()}.00+0700 [APP/PROC/WEB/0] OUT ${message}`;
}

const prepareSessionStub = async (): Promise<void> => undefined;

function storeEntryFor(input: PersistSnapshotInput): LogStoreEntry {
  return {
    key: input.key,
    rawText: input.rawText,
    fetchedAt: input.fetchedAt ?? "2026-04-12T09:14:40.000Z",
    updatedAt: input.fetchedAt ?? "2026-04-12T09:14:40.000Z",
    rowCount: input.rows.length,
    truncated: false,
  };
}

describe("fetchSnapshotsForApps", () => {
  it("returns an empty result when no apps match", async () => {
    const result = await fetchSnapshotsForApps({
      session: { ...sampleSession },
      apps: [],
    });
    expect(result.apps).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.merged).toEqual([]);
  });

  it("fetches each app with bounded redaction and merges chronologically", async () => {
    const prepareSession = vi.fn(async () => undefined);
    const fetchRecentLogsFromTarget = vi.fn(async ({ appName }: { readonly appName: string }) => {
      if (appName === "alpha") {
        return [
          "Retrieving logs for app alpha in org sample-org / space sample as user@example.com...",
          "2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] OUT alpha-late",
          "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT secret",
        ].join("\n");
      }
      return "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT beta-mid\n";
    });
    const persistSnapshot = vi.fn(async (input: PersistSnapshotInput): Promise<LogStoreEntry> => ({
      key: input.key,
      rawText: input.rawText,
      fetchedAt: input.fetchedAt ?? "2026-04-12T09:14:40.000Z",
      updatedAt: input.fetchedAt ?? "2026-04-12T09:14:40.000Z",
      rowCount: input.rows.length,
      truncated: false,
    }));

    const result = await fetchSnapshotsForApps({
      session: { ...sampleSession },
      apps: [
        { name: "alpha", runningInstances: 1 },
        { name: "beta", runningInstances: 1 },
      ],
      persist: true,
      now: () => new Date("2026-04-12T02:14:43.000Z"),
      dependencies: {
        prepareSession,
        fetchRecentLogsFromTarget,
        persistSnapshot,
      },
    });

    expect(prepareSession).toHaveBeenCalledOnce();
    expect(fetchRecentLogsFromTarget).toHaveBeenCalledTimes(2);
    expect(persistSnapshot).toHaveBeenCalledTimes(2);
    expect(result.apps.map((entry) => entry.appName)).toEqual(["alpha", "beta"]);
    expect(result.errors).toEqual([]);
    expect(result.merged.map((row) => row.appName)).toEqual(["alpha", "beta", "alpha"]);
    const alphaSnapshot = result.apps.find((entry) => entry.appName === "alpha");
    expect(alphaSnapshot?.rawText).not.toContain("secret");
    expect(alphaSnapshot?.rawText).toContain("***");
  });

  it("captures per-app errors without failing the batch", async () => {
    const fetchRecentLogsFromTarget = vi.fn(
      async ({ appName }: { readonly appName: string }): Promise<string> => {
        if (appName === "broken") {
          throw new Error("boom");
        }
        return "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT ok\n";
      },
    );
    const result = await fetchSnapshotsForApps({
      session: { ...sampleSession },
      apps: [
        { name: "ok-app", runningInstances: 1 },
        { name: "broken", runningInstances: 1 },
      ],
      dependencies: {
        prepareSession: async () => undefined,
        fetchRecentLogsFromTarget,
      },
    });
    expect(result.apps.map((entry) => entry.appName)).toEqual(["ok-app"]);
    expect(result.errors).toEqual([{ appName: "broken", error: "boom" }]);
  });

  it("records a non-Error failure by its string form and sorts failures by app name", async () => {
    const failure: unknown = "cf logs exited with status 1";
    const result = await fetchSnapshotsForApps({
      session: { ...sampleSession },
      apps: [
        { name: "zeta", runningInstances: 1 },
        { name: "alpha", runningInstances: 1 },
      ],
      dependencies: {
        prepareSession: prepareSessionStub,
        fetchRecentLogsFromTarget: async (): Promise<string> => {
          throw failure;
        },
      },
    });

    expect(result.apps).toEqual([]);
    expect(result.errors).toEqual([
      { appName: "alpha", error: "cf logs exited with status 1" },
      { appName: "zeta", error: "cf logs exited with status 1" },
    ]);
  });

  it("keeps the newest logLimit rows per app and passes the limit on when persisting", async () => {
    const persistSnapshot = vi.fn(async (input: PersistSnapshotInput): Promise<LogStoreEntry> =>
      storeEntryFor(input),
    );

    const result = await fetchSnapshotsForApps({
      session: { ...sampleSession },
      apps: [{ name: "alpha", runningInstances: 1 }],
      logLimit: 2,
      persist: true,
      dependencies: {
        prepareSession: prepareSessionStub,
        fetchRecentLogsFromTarget: async (): Promise<string> =>
          [logLine(40, "one"), logLine(41, "two"), logLine(42, "three")].join("\n"),
        persistSnapshot,
      },
    });

    expect(result.apps[0]?.rows.map((row) => row.message)).toEqual(["two", "three"]);
    expect(persistSnapshot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        key: {
          apiEndpoint: sampleSession.apiEndpoint,
          org: "sample-org",
          space: "sample",
          app: "alpha",
        },
        logLimit: 2,
        rows: [expect.objectContaining({ message: "two" }), expect.objectContaining({ message: "three" })],
      }),
    );
  });

  it("fetches logs with the session's CF home directory and CLI command", async () => {
    const fetchRecentLogsFromTarget = vi.fn(async (): Promise<string> => "");

    await fetchSnapshotsForApps({
      session: { ...sampleSession, cfHomeDir: "/home/test/.cf-tail", command: "/opt/cf/bin/cf" },
      apps: [{ name: "alpha", runningInstances: 1 }],
      dependencies: { prepareSession: prepareSessionStub, fetchRecentLogsFromTarget },
    });

    expect(fetchRecentLogsFromTarget).toHaveBeenCalledExactlyOnceWith({
      appName: "alpha",
      cfHomeDir: "/home/test/.cf-tail",
      command: "/opt/cf/bin/cf",
    });
  });

  it("masks extra secrets in the raw text and the parsed rows", async () => {
    const result = await fetchSnapshotsForApps({
      session: { ...sampleSession },
      apps: [{ name: "alpha", runningInstances: 1 }],
      extraSecrets: ["tenant-token-42"],
      dependencies: {
        prepareSession: prepareSessionStub,
        fetchRecentLogsFromTarget: async (): Promise<string> => logLine(40, "using tenant-token-42"),
      },
    });

    expect(result.apps[0]?.rawText).toBe(logLine(40, "using ***"));
    expect(result.merged.map((row) => row.message)).toEqual(["using ***"]);
  });

  it.each([
    [2.9, 2],
    [0, 4],
    [Number.NaN, 4],
  ])("with concurrency %s fetches at most %i apps at a time", async (concurrency, expectedPeak) => {
    let inFlight = 0;
    let peak = 0;
    const fetchRecentLogsFromTarget = vi.fn(async (): Promise<string> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return "";
    });
    const names = ["a", "b", "c", "d", "e", "f"];

    const result = await fetchSnapshotsForApps({
      session: { ...sampleSession },
      apps: names.map((name) => ({ name, runningInstances: 1 })),
      concurrency,
      dependencies: { prepareSession: prepareSessionStub, fetchRecentLogsFromTarget },
    });

    expect(peak).toBe(expectedPeak);
    expect(fetchRecentLogsFromTarget).toHaveBeenCalledTimes(names.length);
    expect(result.apps.map((entry) => entry.appName)).toEqual(names);
  });
});

describe("tagSnapshotRows", () => {
  it("tags every row of an app snapshot with the app name", () => {
    const rows = parseRecentLogs([logLine(40, "one"), logLine(41, "two")].join("\n"));

    const tagged = tagSnapshotRows({
      appName: "alpha",
      rawText: "",
      rows,
      fetchedAt: "2026-04-12T02:14:43.000Z",
      truncated: false,
    });

    expect(tagged).toEqual([
      expect.objectContaining({ appName: "alpha", message: "one" }),
      expect.objectContaining({ appName: "alpha", message: "two" }),
    ]);
  });
});
