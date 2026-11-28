import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as core from "@saptools/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withOpenSearchClient } from "../../src/cli/client-bootstrap.js";
import type { CredentialOpts, TargetOpts } from "../../src/cli/commandTypes.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cf-log-search-bootstrap-test-"));
  process.env["CF_LOG_SEARCH_SAPTOOLS_ROOT"] = root;
});

afterEach(() => {
  delete process.env["CF_LOG_SEARCH_SAPTOOLS_ROOT"];
  rmSync(root, { recursive: true, force: true });
  // Every test in this file re-spies on the same `core` module exports
  // (discoverDashboardsCredential, createOpenSearchClient, writeCachedCredential,
  // ...); vi.spyOn does not reset an already-spied export's mocked behavior on
  // its own. Without this, one test's .mockRejectedValue (e.g. simulating a
  // cache-write failure) silently persists into every later test, poisoning
  // unrelated assertions about cache reuse — caught by a test that failed
  // only in the full file, not in isolation.
  vi.restoreAllMocks();
});

const BASE_OPTS: TargetOpts & CredentialOpts = {
  region: "br10",
  org: "o",
  space: "s",
  serviceKey: [],
  fallbackBindingApp: [],
  refreshCredential: false,
  verbose: false,
};

describe("withOpenSearchClient", () => {
  it("discovers, caches, and reuses a credential across two calls without a second discovery", async () => {
    const discoverSpy = vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com",
      username: "u",
      password: "p",
      source: "service-key:k",
      instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({
      search: vi.fn(async () => ({ totalHits: 0, hits: [] })),
      count: vi.fn(async () => 0),
      getMapping: vi.fn(async () => ({})),
      raw: vi.fn(async () => ({})),
    });

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    await withOpenSearchClient(BASE_OPTS, async () => undefined);

    expect(discoverSpy).toHaveBeenCalledTimes(1);
  });

  it("drops a cached credential that OpenSearch rejects and rediscovers once", async () => {
    let calls = 0;
    vi.spyOn(core, "discoverDashboardsCredential").mockImplementation(async () => {
      calls += 1;
      return { dashboardsEndpoint: "https://dash.example.com", username: "u", password: `p${String(calls)}`, source: "service-key:k", instance: "cloud-logging" };
    });
    let clientCalls = 0;
    vi.spyOn(core, "createOpenSearchClient").mockImplementation(() => ({
      search: vi.fn(async () => {
        clientCalls += 1;
        if (clientCalls === 2) {
          throw new core.OpenSearchRequestError("rejected", { status: 401 });
        }
        return { totalHits: 0, hits: [] };
      }),
      count: vi.fn(async () => 0),
      getMapping: vi.fn(async () => ({})),
      raw: vi.fn(async () => ({})),
    }));
    const noticeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const search = async (client: core.OpenSearchClient): Promise<void> => {
      await client.search("logs-cfsyslog-*", {});
    };

    await withOpenSearchClient(BASE_OPTS, search);
    await withOpenSearchClient(BASE_OPTS, search);

    expect(calls).toBe(2);
    expect(clientCalls).toBe(3);
    expect(noticeSpy.mock.calls.map((call) => String(call[0])).join("")).toContain("cached dashboards credential from service-key:k was rejected");
  });

  it("does not rediscover when the credential it just discovered is rejected: discovery would only find it again", async () => {
    const discoverSpy = vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({
      search: vi.fn(async () => {
        throw new core.OpenSearchRequestError("OpenSearch request to x failed: HTTP 403", { status: 403 });
      }),
      count: vi.fn(),
      getMapping: vi.fn(),
      raw: vi.fn(),
    });
    const search = async (client: core.OpenSearchClient): Promise<void> => {
      await client.search("logs-cfsyslog-*", {});
    };

    await expect(withOpenSearchClient(BASE_OPTS, search)).rejects.toThrow(/HTTP 403/);
    expect(discoverSpy).toHaveBeenCalledTimes(1);

    // Nor is the rejected credential kept for the next command.
    await expect(withOpenSearchClient(BASE_OPTS, search)).rejects.toThrow(/HTTP 403/);
    expect(discoverSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps a fresh credential that OpenSearch accepted even when the command then failed for another reason", async () => {
    const discoverSpy = vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });

    await expect(
      withOpenSearchClient(BASE_OPTS, async () => {
        throw new core.OpenSearchRequestError("OpenSearch request to x failed: HTTP 400 parsing_exception", { status: 400 });
      }),
    ).rejects.toThrow(/HTTP 400/);
    await withOpenSearchClient(BASE_OPTS, async () => undefined);

    expect(discoverSpy).toHaveBeenCalledTimes(1);
  });

  it("still rediscovers when forgetting the rejected cached credential fails", async () => {
    let calls = 0;
    vi.spyOn(core, "discoverDashboardsCredential").mockImplementation(async () => {
      calls += 1;
      return { dashboardsEndpoint: "https://dash.example.com", username: "u", password: `p${String(calls)}`, source: "service-key:k", instance: "cloud-logging" };
    });
    let workCalls = 0;
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });
    vi.spyOn(core, "deleteCachedCredential").mockRejectedValue(new Error("EACCES: permission denied"));
    const noticeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    const result = await withOpenSearchClient(BASE_OPTS, async () => {
      workCalls += 1;
      if (workCalls === 1) {
        throw new core.OpenSearchRequestError("rejected", { status: 401 });
      }
      return "rows";
    });

    expect(result).toBe("rows");
    expect(calls).toBe(2);
    expect(noticeSpy.mock.calls.map((call) => String(call[0])).join("")).toContain("could not forget the rejected dashboards credential");
  });

  it("suggests --refresh-credential when a cached credential's endpoint no longer answers", async () => {
    // A recreated instance leaves the cache pointing at a host that is gone; that is not an auth
    // rejection, so nothing would rediscover it until the entry expires.
    vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://gone.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });
    const noticeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dnsFailure = Object.assign(new Error("getaddrinfo ENOTFOUND gone.example.com"), { code: "ENOTFOUND" });
    const unreachable = new core.OpenSearchRequestError("OpenSearch request to x failed: fetch failed (getaddrinfo ENOTFOUND gone.example.com)", {
      cause: new TypeError("fetch failed", { cause: dnsFailure }),
    });
    // What the Cloud Foundry router answers for a route nothing is bound to any more.
    const routeGone = new core.OpenSearchRequestError(
      "OpenSearch request to x failed: HTTP 404 404 Not Found: Requested route ('gone.example.com') does not exist.",
      { status: 404 },
    );

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    for (const failure of [unreachable, routeGone]) {
      await expect(
        withOpenSearchClient(BASE_OPTS, async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
    }

    const hints = noticeSpy.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("--refresh-credential"));
    expect(hints).toHaveLength(2);
  });

  it("does not blame the cached credential for a 404 from OpenSearch itself or a network that is down", async () => {
    // A rolled-over index or an expired Point-in-Time answers 404 from a perfectly good instance,
    // and refusing a connection or failing DNS for a moment says nothing about the instance either.
    vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });
    const noticeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const failures = [
      new core.OpenSearchRequestError('OpenSearch request to x failed: HTTP 404 {"error":{"type":"index_not_found_exception"}}', { status: 404 }),
      new core.OpenSearchRequestError("OpenSearch request to x failed: fetch failed (connect ECONNREFUSED 10.0.0.1:443)", {
        cause: new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }),
      }),
      new core.OpenSearchRequestError("OpenSearch request to x failed: fetch failed (getaddrinfo EAI_AGAIN dash.example.com)", {
        cause: new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }) }),
      }),
    ];

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    for (const failure of failures) {
      await expect(
        withOpenSearchClient(BASE_OPTS, async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
    }

    expect(noticeSpy.mock.calls.map((call) => String(call[0])).join("")).not.toContain("--refresh-credential");
  });

  it("does not suggest --refresh-credential for a credential it has just discovered", async () => {
    vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://gone.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });
    const noticeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expect(
      withOpenSearchClient(BASE_OPTS, async () => {
        throw new core.OpenSearchRequestError("OpenSearch request to x failed: HTTP 404 Not Found", { status: 404 });
      }),
    ).rejects.toThrow(/HTTP 404/);

    expect(noticeSpy.mock.calls.map((call) => String(call[0])).join("")).not.toContain("--refresh-credential");
  });

  it("respects --refresh-credential by skipping the cache read even when a live entry exists", async () => {
    const discoverSpy = vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(async () => ({ totalHits: 0, hits: [] })), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    await withOpenSearchClient({ ...BASE_OPTS, refreshCredential: true }, async () => undefined);

    expect(discoverSpy).toHaveBeenCalledTimes(2);
  });

  it("--verbose prints which cached credential is being reused", async () => {
    vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });
    const noticeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    await withOpenSearchClient({ ...BASE_OPTS, verbose: true }, async () => undefined);

    const written = noticeSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(written).toContain("[verbose] using cached dashboards credential from service-key:k");
    noticeSpy.mockRestore();
  });

  it("re-throws an error that is not an auth rejection, without rediscovering", async () => {
    const discoverSpy = vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({
      search: vi.fn(async () => {
        throw new Error("connection reset");
      }),
      count: vi.fn(),
      getMapping: vi.fn(),
      raw: vi.fn(),
    });

    await expect(
      withOpenSearchClient(BASE_OPTS, async (client) => {
        await client.search("logs-cfsyslog-*", {});
      }),
    ).rejects.toThrow("connection reset");
    expect(discoverSpy).toHaveBeenCalledTimes(1);
  });

  it("rewrites the --allow-mint-credential mention out of a discovery failure", async () => {
    vi.spyOn(core, "discoverDashboardsCredential").mockRejectedValue(
      new Error(
        "Could not resolve Cloud Logging dashboards credentials. Pass --allow-mint-credential to temporarily disable SAML and mint a new key as a last resort (disruptive: breaks SSO dashboards login for all users during the window).",
      ),
    );

    await expect(withOpenSearchClient(BASE_OPTS, async () => undefined)).rejects.toThrow(
      "Could not resolve Cloud Logging dashboards credentials.",
    );
    await expect(withOpenSearchClient(BASE_OPTS, async () => undefined)).rejects.not.toThrow(/allow-mint-credential/);
  });

  it("still returns the work result when caching the freshly discovered credential fails", async () => {
    vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });
    vi.spyOn(core, "writeCachedCredential").mockRejectedValue(new Error("disk full"));
    const noticeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const result = await withOpenSearchClient(BASE_OPTS, async () => "search-result");

    expect(result).toBe("search-result");
    expect(noticeSpy.mock.calls.map((call) => String(call[0])).join("")).toContain("could not save the dashboards credential for reuse");
    noticeSpy.mockRestore();
  });

  it("reuses a cached credential when --service-key pins allow its source", async () => {
    const discoverSpy = vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    await withOpenSearchClient({ ...BASE_OPTS, serviceKey: ["k"] }, async () => undefined);

    expect(discoverSpy).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a cached credential whose source --service-key pins reject", async () => {
    const discoverSpy = vi.spyOn(core, "discoverDashboardsCredential").mockResolvedValue({
      dashboardsEndpoint: "https://dash.example.com", username: "u", password: "p", source: "service-key:k", instance: "cloud-logging",
    });
    vi.spyOn(core, "createOpenSearchClient").mockReturnValue({ search: vi.fn(), count: vi.fn(), getMapping: vi.fn(), raw: vi.fn() });

    await withOpenSearchClient(BASE_OPTS, async () => undefined);
    await withOpenSearchClient({ ...BASE_OPTS, serviceKey: ["some-other-key"] }, async () => undefined);

    expect(discoverSpy).toHaveBeenCalledTimes(2);
  });
});
