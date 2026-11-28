import { access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CfEventsRuntime } from "../../src/runtime.js";
import type { CfCredentials } from "../../src/types.js";

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

type CfReply = { readonly stdout: string } | { readonly stderr: string };

interface CfInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

const NOW = new Date("2026-05-22T12:00:00.000Z");
const CREDENTIALS: CfCredentials = { email: "user@example.com", password: "secret" };
const APP_GUID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const API_ENDPOINT = "https://api.cf.ap10.hana.ondemand.com";

/** Replaces the CF CLI with `reply`, recording every invocation. */
function installFakeCf(reply: (args: readonly string[]) => CfReply): CfInvocation[] {
  const invocations: CfInvocation[] = [];
  const execFile = vi.fn(
    (
      command: string,
      args: readonly string[],
      options: { readonly env: NodeJS.ProcessEnv },
      callback: ExecFileCallback,
    ): void => {
      invocations.push({ command, args, env: options.env });
      const result = reply(args);
      if ("stderr" in result) {
        const error = new Error(`Command failed: cf ${args.join(" ")}`);
        callback(Object.assign(error, { stderr: result.stderr }), "", result.stderr);
        return;
      }
      callback(null, result.stdout, "");
    },
  );
  vi.doMock("node:child_process", () => ({ execFile }));
  return invocations;
}

/** Answers login commands with OK, `cf app --guid` with APP_GUID, and `cf curl` from `bodies`. */
function respondLikeCf(bodies: Readonly<Record<string, unknown>>): (args: readonly string[]) => CfReply {
  return (args) => {
    if (args[0] === "app") {
      return { stdout: `${APP_GUID}\n` };
    }
    if (args[0] !== "curl") {
      return { stdout: "OK\n" };
    }
    const path = args[1] ?? "";
    const body = bodies[path];
    return body === undefined ? { stderr: `unexpected path ${path}` } : { stdout: JSON.stringify(body) };
  };
}

function sessionHome(invocations: readonly CfInvocation[]): string {
  const homes = new Set(invocations.map((call) => call.env["CF_HOME"]));
  expect(homes.size).toBe(1);
  const [home] = homes;
  if (home === undefined) {
    throw new Error("The CF CLI ran without CF_HOME.");
  }
  return home;
}

/** Imports the runtime after the CF CLI mock so its default dependencies use the fake. */
async function createRuntime(): Promise<CfEventsRuntime> {
  const runtime = await import("../../src/runtime.js");
  return new runtime.CfEventsRuntime({ ...runtime.createDefaultDependencies(), now: () => NOW });
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("CF_EVENTS_CF_BIN", undefined);
});

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.unstubAllEnvs();
});

describe("CfEventsRuntime with the default CF CLI wiring", () => {
  it("logs in under a temporary CF_HOME, reads the app over cf curl, then removes CF_HOME", async () => {
    const invocations = installFakeCf(
      respondLikeCf({
        [`/v3/apps/${APP_GUID}`]: { guid: APP_GUID, name: "orders-srv", state: "STARTED" },
        [`/v3/apps/${APP_GUID}/processes/web/stats`]: {
          resources: [
            {
              type: "web",
              index: 0,
              state: "RUNNING",
              uptime: 120,
              usage: { cpu: 0.05, mem: 1024, disk: 2048 },
              mem_quota: 4096,
              disk_quota: 8192,
            },
          ],
        },
        [`/v3/apps/${APP_GUID}/ssh_enabled`]: { enabled: true, reason: "" },
        [`/v3/audit_events?target_guids=${APP_GUID}&order_by=-created_at&per_page=1`]: {
          pagination: { next: null },
          resources: [{ guid: "e-1", type: "audit.app.start", created_at: "2026-05-22T11:00:00Z" }],
        },
      }),
    );
    const runtime = await createRuntime();

    const health = await runtime.getStatus("ap10/demo-org/dev/orders-srv", CREDENTIALS);

    expect(health).toMatchObject({
      appName: "orders-srv",
      appGuid: APP_GUID,
      requestedState: "STARTED",
      sshEnabled: true,
      lastEvent: { guid: "e-1", type: "audit.app.start", createdAt: "2026-05-22T11:00:00Z" },
    });
    expect(health.instances).toEqual([
      {
        type: "web",
        index: 0,
        state: "RUNNING",
        uptimeSeconds: 120,
        cpu: 0.05,
        memBytes: 1024,
        memQuotaBytes: 4096,
        diskBytes: 2048,
        diskQuotaBytes: 8192,
      },
    ]);
    expect(invocations.slice(0, 4).map((call) => call.args)).toEqual([
      ["api", API_ENDPOINT],
      ["auth"],
      ["target", "-o", "demo-org", "-s", "dev"],
      ["app", "orders-srv", "--guid"],
    ]);
    const curlCalls = invocations.slice(4).map((call) => call.args.join(" "));
    expect(curlCalls).toHaveLength(4);
    expect(curlCalls).toEqual(
      expect.arrayContaining([
        `curl /v3/apps/${APP_GUID}`,
        `curl /v3/apps/${APP_GUID}/processes/web/stats`,
        `curl /v3/apps/${APP_GUID}/ssh_enabled`,
        `curl /v3/audit_events?target_guids=${APP_GUID}&order_by=-created_at&per_page=1`,
      ]),
    );
    expect(invocations[1]?.env).toMatchObject({ CF_USERNAME: "user@example.com", CF_PASSWORD: "secret" });
    expect(invocations.every((call) => call.command === "cf")).toBe(true);
    const cfHome = sessionHome(invocations);
    expect(cfHome.startsWith(join(tmpdir(), "saptools-cf-events-"))).toBe(true);
    await expect(access(cfHome)).rejects.toHaveProperty("code", "ENOENT");
  });

  it("resolves the org and space GUIDs over cf curl before listing space audit events", async () => {
    const auditPath =
      "/v3/audit_events?space_guids=space-1&order_by=-created_at&per_page=10" +
      "&types=audit.app.crash&created_ats%5Bgt%5D=2026-05-22T11%3A00%3A00Z";
    const invocations = installFakeCf(
      respondLikeCf({
        "/v3/organizations?names=demo-org": { resources: [{ guid: "org-1", name: "demo-org" }] },
        "/v3/spaces?names=dev&organization_guids=org-1": { resources: [{ guid: "space-1", name: "dev" }] },
        [auditPath]: {
          pagination: { next: null },
          resources: [
            {
              guid: "e-1",
              type: "audit.app.crash",
              created_at: "2026-05-22T11:30:00Z",
              target: { guid: "app-b", type: "app", name: "billing-srv" },
            },
          ],
        },
      }),
    );
    const runtime = await createRuntime();

    const events = await runtime.fetchEvents("ap10/demo-org/dev", CREDENTIALS, {
      limit: 10,
      since: "1h",
      types: ["audit.app.crash"],
    });

    expect(events.map((event) => [event.guid, event.target.name])).toEqual([["e-1", "billing-srv"]]);
    expect(invocations.map((call) => call.args)).toEqual([
      ["api", API_ENDPOINT],
      ["auth"],
      ["target", "-o", "demo-org", "-s", "dev"],
      ["curl", "/v3/organizations?names=demo-org"],
      ["curl", "/v3/spaces?names=dev&organization_guids=org-1"],
      ["curl", auditPath],
    ]);
    await expect(access(sessionHome(invocations))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("stops after a rejected login and still removes the temporary CF_HOME", async () => {
    const invocations = installFakeCf((args) =>
      args[0] === "auth" ? { stderr: "Credentials were rejected, please try again." } : { stdout: "OK\n" },
    );
    const runtime = await createRuntime();

    await expect(runtime.getStatus("ap10/demo-org/dev/orders-srv", CREDENTIALS)).rejects.toThrow(
      "Failed to authenticate the Cloud Foundry CLI. (cli: Credentials were rejected, please try again.)",
    );

    expect(invocations.map((call) => call.args[0])).toEqual(["api", "auth"]);
    await expect(access(sessionHome(invocations))).rejects.toHaveProperty("code", "ENOENT");
  });
});
