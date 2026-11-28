import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DbSyncTarget, RuntimeDbSyncState } from "../../src/types.js";

let tempHome: string;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "saptools-db-sync-test-"));
  vi.resetModules();
  vi.doMock("node:os", async () => {
    const actual = await vi.importActual<typeof NodeOs>("node:os");
    return { ...actual, homedir: () => tempHome };
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock("../../src/cf/index.js");
  vi.doUnmock("node:os");
  await rm(tempHome, { recursive: true, force: true });
});

const ORDERS_TARGET: DbSyncTarget = {
  selector: "ap10/org-alpha/dev/orders-srv",
  regionKey: "ap10",
  apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
  orgName: "org-alpha",
  spaceName: "dev",
  appName: "orders-srv",
};

function settledDbRuntimeState(overrides: Partial<RuntimeDbSyncState>): RuntimeDbSyncState {
  return {
    syncId: "external-db-sync",
    status: "completed",
    startedAt: "2026-04-24T00:00:00.000Z",
    updatedAt: "2026-04-24T00:00:02.000Z",
    finishedAt: "2026-04-24T00:00:02.000Z",
    requestedTargets: [ORDERS_TARGET.selector],
    completedTargets: [ORDERS_TARGET.selector],
    snapshot: { version: 1, syncedAt: "2026-04-24T00:00:02.000Z", entries: [] },
    ...overrides,
  };
}

async function holdDbSyncLock(runtimeState: RuntimeDbSyncState): Promise<void> {
  const { cfDbRuntimeStatePath, cfDbSyncLockPath } = await import("../../src/paths.js");
  await mkdir(dirname(cfDbRuntimeStatePath()), { recursive: true });
  await writeFile(cfDbRuntimeStatePath(), `${JSON.stringify(runtimeState, null, 2)}\n`, "utf8");
  await writeFile(cfDbSyncLockPath(), "locked\n", "utf8");
}

function mockUnusedCfCli(): void {
  vi.doMock("../../src/cf/index.js", () => ({
    cfApi: vi.fn(),
    cfAuth: vi.fn(),
    cfTargetOrg: vi.fn(),
    cfTargetSpace: vi.fn(),
    cfEnv: vi.fn(),
  }));
}

const HANA_ENV_OUTPUT = [
  "Getting env variables for app orders-srv in org org-alpha / space dev as user@example.com...",
  "",
  "System-Provided:",
  "VCAP_SERVICES: {",
  '  "hana": [',
  "    {",
  '      "name": "hana-primary",',
  '      "label": "hana",',
  '      "plan": "hdi-shared",',
  '      "credentials": {',
  '        "host": "hana.example.internal",',
  '        "port": "443",',
  '        "user": "DB_USER",',
  '        "password": "db-password",',
  '        "schema": "APP_SCHEMA",',
  '        "hdi_user": "HDI_USER",',
  '        "hdi_password": "HDI_PASSWORD",',
  '        "url": "jdbc:sap://hana.example.internal:443",',
  '        "database_id": "DB-123",',
  '        "certificate": "-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----"',
  "      }",
  "    }",
  "  ]",
  "}",
  "",
  "VCAP_APPLICATION: {",
  '  "application_name": "orders-srv"',
  "}",
].join("\n");

describe("runDbSync", () => {
  it("syncs every targeted app and groups CF calls by region, org, and space", async () => {
    const cfApi = vi.fn().mockResolvedValue(void 0);
    const cfAuth = vi.fn().mockResolvedValue(void 0);
    const cfTargetOrg = vi.fn().mockResolvedValue(void 0);
    const cfTargetSpace = vi.fn().mockResolvedValue(void 0);
    const cfEnv = vi.fn(async (appName: string): Promise<string> => {
      if (appName === "orders-srv") {
        return HANA_ENV_OUTPUT;
      }
      return "VCAP_SERVICES: {}\nVCAP_APPLICATION: {}";
    });

    vi.doMock("../../src/cf/index.js", () => ({
      cfApi,
      cfAuth,
      cfTargetOrg,
      cfTargetSpace,
      cfEnv,
    }));

    const { runDbSync } = await import("../../src/db-sync.js");
    const result = await runDbSync({
      email: "user@example.com",
      password: "secret-password",
      targets: [
        {
          selector: "ap10/org-alpha/dev/orders-srv",
          regionKey: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          orgName: "org-alpha",
          spaceName: "dev",
          appName: "orders-srv",
        },
        {
          selector: "ap10/org-alpha/dev/worker-srv",
          regionKey: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          orgName: "org-alpha",
          spaceName: "dev",
          appName: "worker-srv",
        },
      ],
    });

    expect(cfApi).toHaveBeenCalledTimes(1);
    expect(cfAuth).toHaveBeenCalledTimes(1);
    expect(cfTargetOrg).toHaveBeenCalledTimes(1);
    expect(cfTargetSpace).toHaveBeenCalledTimes(1);
    expect(cfEnv).toHaveBeenCalledTimes(2);

    expect(result.snapshot.entries).toEqual([
      expect.objectContaining({
        selector: "ap10/org-alpha/dev/orders-srv",
        appName: "orders-srv",
        bindings: [expect.objectContaining({ kind: "hana", name: "hana-primary" })],
      }),
      expect.objectContaining({
        selector: "ap10/org-alpha/dev/worker-srv",
        appName: "worker-srv",
        bindings: [],
      }),
    ]);
  });

  it("records an app-level error and continues with the remaining apps", async () => {
    const cfEnv = vi.fn(async (appName: string): Promise<string> => {
      if (appName === "broken-srv") {
        throw new Error("cf env failed: permission denied");
      }
      return HANA_ENV_OUTPUT;
    });

    vi.doMock("../../src/cf/index.js", () => ({
      cfApi: vi.fn().mockResolvedValue(void 0),
      cfAuth: vi.fn().mockResolvedValue(void 0),
      cfTargetOrg: vi.fn().mockResolvedValue(void 0),
      cfTargetSpace: vi.fn().mockResolvedValue(void 0),
      cfEnv,
    }));

    const { runDbSync } = await import("../../src/db-sync.js");
    const result = await runDbSync({
      email: "user@example.com",
      password: "secret-password",
      targets: [
        {
          selector: "ap10/org-alpha/dev/broken-srv",
          regionKey: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          orgName: "org-alpha",
          spaceName: "dev",
          appName: "broken-srv",
        },
        {
          selector: "ap10/org-alpha/dev/orders-srv",
          regionKey: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          orgName: "org-alpha",
          spaceName: "dev",
          appName: "orders-srv",
        },
      ],
    });

    expect(result.snapshot.entries).toEqual([
      expect.objectContaining({
        selector: "ap10/org-alpha/dev/broken-srv",
        error: "cf env failed: permission denied",
        bindings: [],
      }),
      expect.objectContaining({
        selector: "ap10/org-alpha/dev/orders-srv",
        bindings: [expect.objectContaining({ kind: "hana" })],
      }),
    ]);
  });

  it("records region authentication failures on every target in that region", async () => {
    const cfTargetOrg = vi.fn();
    const cfTargetSpace = vi.fn();
    const cfEnv = vi.fn();

    vi.doMock("../../src/cf/index.js", () => ({
      cfApi: vi.fn().mockResolvedValue(void 0),
      cfAuth: vi.fn().mockRejectedValue(new Error("auth denied")),
      cfTargetOrg,
      cfTargetSpace,
      cfEnv,
    }));

    const { runDbSync } = await import("../../src/db-sync.js");
    const result = await runDbSync({
      email: "user@example.com",
      password: "secret-password",
      targets: [
        {
          selector: "ap10/org-alpha/dev/api-app",
          regionKey: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          orgName: "org-alpha",
          spaceName: "dev",
          appName: "api-app",
        },
        {
          selector: "ap10/org-alpha/jobs/job-app",
          regionKey: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          orgName: "org-alpha",
          spaceName: "jobs",
          appName: "job-app",
        },
      ],
    });

    expect(cfTargetOrg).not.toHaveBeenCalled();
    expect(cfTargetSpace).not.toHaveBeenCalled();
    expect(cfEnv).not.toHaveBeenCalled();
    expect(result.snapshot.entries).toEqual([
      expect.objectContaining({
        selector: "ap10/org-alpha/dev/api-app",
        error: "auth denied",
        bindings: [],
      }),
      expect.objectContaining({
        selector: "ap10/org-alpha/jobs/job-app",
        error: "auth denied",
        bindings: [],
      }),
    ]);
  });

  it("reuses a completed DB runtime snapshot when another process already holds the DB lock", async () => {
    vi.doMock("../../src/cf/index.js", () => ({
      cfApi: vi.fn(),
      cfAuth: vi.fn(),
      cfTargetOrg: vi.fn(),
      cfTargetSpace: vi.fn(),
      cfEnv: vi.fn(),
    }));

    const { cfDbRuntimeStatePath, cfDbSyncLockPath } = await import("../../src/paths.js");
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(cfDbRuntimeStatePath()), { recursive: true });
    await writeFile(
      cfDbRuntimeStatePath(),
      `${JSON.stringify(
        {
          syncId: "external-db-sync",
          status: "completed",
          startedAt: "2026-04-24T00:00:00.000Z",
          updatedAt: "2026-04-24T00:00:02.000Z",
          finishedAt: "2026-04-24T00:00:02.000Z",
          requestedTargets: ["ap10/org-alpha/dev/orders-srv"],
          completedTargets: ["ap10/org-alpha/dev/orders-srv"],
          snapshot: {
            version: 1,
            syncedAt: "2026-04-24T00:00:02.000Z",
            entries: [
              {
                selector: "ap10/org-alpha/dev/orders-srv",
                regionKey: "ap10",
                orgName: "org-alpha",
                spaceName: "dev",
                appName: "orders-srv",
                syncedAt: "2026-04-24T00:00:02.000Z",
                bindings: [],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(cfDbSyncLockPath(), "locked\n", "utf8");

    const { runDbSync } = await import("../../src/db-sync.js");
    await expect(
      runDbSync({
        email: "user@example.com",
        password: "secret-password",
        targets: [
          {
            selector: "ap10/org-alpha/dev/orders-srv",
            regionKey: "ap10",
            apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
            orgName: "org-alpha",
            spaceName: "dev",
            appName: "orders-srv",
          },
        ],
      }),
    ).resolves.toMatchObject({
      snapshot: {
        entries: [{ selector: "ap10/org-alpha/dev/orders-srv" }],
      },
    });
  });

  it("rejects an empty DB target list", async () => {
    vi.doMock("../../src/cf/index.js", () => ({
      cfApi: vi.fn(),
      cfAuth: vi.fn(),
      cfTargetOrg: vi.fn(),
      cfTargetSpace: vi.fn(),
      cfEnv: vi.fn(),
    }));

    const { runDbSync } = await import("../../src/db-sync.js");
    await expect(
      runDbSync({
        email: "user@example.com",
        password: "secret-password",
        targets: [],
      }),
    ).rejects.toThrow(/No DB sync targets/);
  });

  it("logs that it waits for another DB sync in verbose mode", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    mockUnusedCfCli();
    await holdDbSyncLock(settledDbRuntimeState({}));

    const { runDbSync } = await import("../../src/db-sync.js");
    await expect(
      runDbSync({
        email: "user@example.com",
        password: "secret-password",
        targets: [ORDERS_TARGET],
        verbose: true,
      }),
    ).resolves.toMatchObject({ requestedTargets: [ORDERS_TARGET.selector] });

    expect(stdout.mock.calls.map(([chunk]) => String(chunk))).toContain(
      "[cf-sync/db] Another DB sync is already running, waiting for it to finish...\n",
    );
  });

  it("fails with the recorded reason when the DB sync it waited for failed", async () => {
    mockUnusedCfCli();
    await holdDbSyncLock(settledDbRuntimeState({ status: "failed", error: "cf env crashed", completedTargets: [] }));

    const { runDbSync } = await import("../../src/db-sync.js");
    await expect(
      runDbSync({ email: "user@example.com", password: "secret-password", targets: [ORDERS_TARGET] }),
    ).rejects.toThrow("The active DB sync failed: cf env crashed");
  });

  it("fails without a reason when the DB sync it waited for recorded no error", async () => {
    mockUnusedCfCli();
    await holdDbSyncLock(settledDbRuntimeState({ status: "failed", completedTargets: [] }));

    const { runDbSync } = await import("../../src/db-sync.js");
    await expect(
      runDbSync({ email: "user@example.com", password: "secret-password", targets: [ORDERS_TARGET] }),
    ).rejects.toThrow(/^The active DB sync failed$/);
  });

  it("shares one in-flight DB sync between concurrent callers", async () => {
    const cfApi = vi.fn().mockResolvedValue(void 0);
    const cfEnv = vi.fn(async (): Promise<string> => HANA_ENV_OUTPUT);
    vi.doMock("../../src/cf/index.js", () => ({
      cfApi,
      cfAuth: vi.fn().mockResolvedValue(void 0),
      cfTargetOrg: vi.fn().mockResolvedValue(void 0),
      cfTargetSpace: vi.fn().mockResolvedValue(void 0),
      cfEnv,
    }));

    const { runDbSync } = await import("../../src/db-sync.js");
    const options = { email: "user@example.com", password: "secret-password", targets: [ORDERS_TARGET] };
    const [firstResult, secondResult] = await Promise.all([runDbSync(options), runDbSync(options)]);

    expect(secondResult).toBe(firstResult);
    expect(firstResult.snapshot.entries).toEqual([
      expect.objectContaining({ selector: ORDERS_TARGET.selector, bindings: [expect.objectContaining({ kind: "hana" })] }),
    ]);
    expect(cfApi).toHaveBeenCalledTimes(1);
    expect(cfEnv).toHaveBeenCalledTimes(1);
  });
});

describe("resolveDbSyncTargetsFromCurrentTopology", () => {
  it("resolves an explicit selector without a topology snapshot", async () => {
    const { resolveDbSyncTargetsFromCurrentTopology } = await import("../../src/db-sync.js");

    await expect(
      resolveDbSyncTargetsFromCurrentTopology("ap10/org-alpha/dev/orders-srv"),
    ).resolves.toEqual([
      {
        selector: "ap10/org-alpha/dev/orders-srv",
        regionKey: "ap10",
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        orgName: "org-alpha",
        spaceName: "dev",
        appName: "orders-srv",
      },
    ]);
  });

  it("resolves every app from the stable topology snapshot", async () => {
    const { writeStructure } = await import("../../src/structure.js");
    await writeStructure({
      syncedAt: "2026-04-24T00:00:00.000Z",
      regions: [
        {
          key: "ap10",
          label: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          accessible: true,
          orgs: [
            {
              name: "org-alpha",
              spaces: [{ name: "dev", apps: [{ name: "orders-srv" }] }],
            },
          ],
        },
      ],
    });

    const { resolveDbSyncTargetsFromCurrentTopology } = await import("../../src/db-sync.js");
    await expect(resolveDbSyncTargetsFromCurrentTopology()).resolves.toEqual([
      {
        selector: "ap10/org-alpha/dev/orders-srv",
        regionKey: "ap10",
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        orgName: "org-alpha",
        spaceName: "dev",
        appName: "orders-srv",
      },
    ]);
  });

  it("falls back to a completed runtime topology snapshot when the stable file is missing", async () => {
    const { cfRuntimeStatePath } = await import("../../src/paths.js");
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(cfRuntimeStatePath()), { recursive: true });
    await writeFile(
      cfRuntimeStatePath(),
      `${JSON.stringify(
        {
          syncId: "topology-runtime",
          status: "completed",
          startedAt: "2026-04-24T00:00:00.000Z",
          updatedAt: "2026-04-24T00:00:02.000Z",
          finishedAt: "2026-04-24T00:00:02.000Z",
          requestedRegionKeys: ["ap10"],
          completedRegionKeys: ["ap10"],
          structure: {
            syncedAt: "2026-04-24T00:00:02.000Z",
            regions: [
              {
                key: "ap10",
                label: "ap10",
                apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
                accessible: true,
                orgs: [
                  {
                    name: "org-alpha",
                    spaces: [{ name: "dev", apps: [{ name: "orders-srv" }] }],
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const { resolveDbSyncTargetsFromCurrentTopology } = await import("../../src/db-sync.js");
    await expect(
      resolveDbSyncTargetsFromCurrentTopology("orders-srv"),
    ).resolves.toEqual([
      {
        selector: "ap10/org-alpha/dev/orders-srv",
        regionKey: "ap10",
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        orgName: "org-alpha",
        spaceName: "dev",
        appName: "orders-srv",
      },
    ]);
  });

  it("rejects DB target resolution while topology sync is still running", async () => {
    const { cfRuntimeStatePath } = await import("../../src/paths.js");
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(cfRuntimeStatePath()), { recursive: true });
    await writeFile(
      cfRuntimeStatePath(),
      `${JSON.stringify(
        {
          syncId: "topology-running",
          status: "running",
          startedAt: "2026-04-24T00:00:00.000Z",
          updatedAt: "2026-04-24T00:00:01.000Z",
          requestedRegionKeys: ["ap10"],
          completedRegionKeys: [],
          structure: {
            syncedAt: "2026-04-24T00:00:01.000Z",
            regions: [],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const { resolveDbSyncTargetsFromCurrentTopology } = await import("../../src/db-sync.js");
    await expect(
      resolveDbSyncTargetsFromCurrentTopology("orders-srv"),
    ).rejects.toThrow(/still running/);
  });

  it("rejects an empty topology snapshot when no apps are cached", async () => {
    const { writeStructure } = await import("../../src/structure.js");
    await writeStructure({
      syncedAt: "2026-04-24T00:00:00.000Z",
      regions: [
        {
          key: "ap10",
          label: "ap10",
          apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
          accessible: true,
          orgs: [],
        },
      ],
    });

    const { resolveDbSyncTargetsFromCurrentTopology } = await import("../../src/db-sync.js");
    await expect(resolveDbSyncTargetsFromCurrentTopology()).rejects.toThrow(/No apps were found/);
  });

  it("does not resolve DB targets from the structure of a failed topology sync", async () => {
    const { cfRuntimeStatePath } = await import("../../src/paths.js");
    await mkdir(dirname(cfRuntimeStatePath()), { recursive: true });
    await writeFile(
      cfRuntimeStatePath(),
      `${JSON.stringify(
        {
          syncId: "topology-failed",
          status: "failed",
          startedAt: "2026-04-24T00:00:00.000Z",
          updatedAt: "2026-04-24T00:00:02.000Z",
          finishedAt: "2026-04-24T00:00:02.000Z",
          error: "region walk crashed",
          requestedRegionKeys: ["ap10"],
          completedRegionKeys: ["ap10"],
          structure: {
            syncedAt: "2026-04-24T00:00:02.000Z",
            regions: [
              {
                key: "ap10",
                label: "ap10",
                apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
                accessible: true,
                orgs: [{ name: "org-alpha", spaces: [{ name: "dev", apps: [{ name: "orders-srv" }] }] }],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const { resolveDbSyncTargetsFromCurrentTopology } = await import("../../src/db-sync.js");
    await expect(resolveDbSyncTargetsFromCurrentTopology()).rejects.toThrow(
      "Run `cf-sync sync` first to build a topology snapshot before syncing DB bindings.",
    );
  });
});
