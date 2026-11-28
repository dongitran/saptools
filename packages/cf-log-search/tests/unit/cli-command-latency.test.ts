import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registerLatencyCommand } from "../../src/cli/commands/latency.js";

interface SearchBody {
  readonly aggs?: {
    readonly by_bucket?: {
      readonly terms?: { readonly field?: string; readonly size?: number; readonly script?: { readonly lang?: string; readonly source?: string } };
    };
  };
  readonly query?: { readonly bool?: { readonly filter?: readonly unknown[] } };
}

const searchMock = vi.fn(
  async (
    _index: string,
    _body: SearchBody,
  ): Promise<{ totalHits: number; hits: never[]; aggregations: Record<string, unknown> | undefined }> => ({
    totalHits: 0,
    hits: [],
    aggregations: {
      by_bucket: {
        buckets: [
          { key: "acme-svc-config", doc_count: 500, latency_percentiles: { values: { "50.0": 12.5, "95.0": 88.2, "99.0": 210.7 } } },
        ],
      },
    },
  }),
);

vi.mock("../../src/cli/client-bootstrap.js", () => ({
  withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
    await work({ search: searchMock });
  }),
}));

describe("latency command", () => {
  beforeEach(() => {
    searchMock.mockClear();
  });

  it("prints p50/p95/p99 per bucket", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--format", "json"]);

    const printed = JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""));
    expect(printed).toEqual([{ BUCKET: "acme-svc-config", P50_MS: 12.5, P95_MS: 88.2, P99_MS: 210.7, DOC_COUNT: 500 }]);
    logSpy.mockRestore();
  });

  it("rejects an unknown --by value before any network call", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "latency", "--by", "nonsense"])).rejects.toThrow(/--by must be "app" or "route"/);
  });

  // A WebSocket upgrade's router row records how long the connection stayed open, often minutes,
  // which says nothing about request latency and drags p95/p99 far up.
  it("leaves HTTP 101 upgrades out of the percentiles by default", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--format", "json"]);

    const query = searchMock.mock.calls[0]?.[1].query as { bool?: { must_not?: readonly unknown[] } } | undefined;
    expect(query?.bool?.must_not).toEqual([{ term: { response_status: 101 } }]);
    logSpy.mockRestore();
  });

  it("--include-upgrades keeps HTTP 101 upgrades in", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--include-upgrades", "--format", "json"]);

    const query = searchMock.mock.calls[0]?.[1].query as { bool?: { must_not?: readonly unknown[] } } | undefined;
    expect(query?.bool?.must_not).toBeUndefined();
    logSpy.mockRestore();
  });

  it("buckets by app_name.keyword by default", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--format", "json"]);

    expect(searchMock.mock.calls[0]?.[1].aggs?.by_bucket?.terms?.field).toBe("app_name.keyword");
    logSpy.mockRestore();
  });

  it("--by route buckets by request path with the query string stripped", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--by", "route", "--format", "json"]);

    const terms = searchMock.mock.calls[0]?.[1].aggs?.by_bucket?.terms;
    expect(terms?.field).toBeUndefined();
    expect(terms?.script?.lang).toBe("painless");
    expect(terms?.script?.source).toContain("request.keyword");
    logSpy.mockRestore();
  });

  it("--by route --with-query-string buckets by the raw request.keyword field", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--by", "route", "--with-query-string", "--format", "json"]);

    const terms = searchMock.mock.calls[0]?.[1].aggs?.by_bucket?.terms;
    expect(terms?.field).toBe("request.keyword");
    expect(terms?.script).toBeUndefined();
    logSpy.mockRestore();
  });

  it("--by route points a timeout of the route script at a narrower window or --with-query-string", async () => {
    searchMock.mockRejectedValueOnce(new Error("OpenSearch request to logs-cfsyslog-*/_search timed out after 60000ms."));
    const program = new Command();
    registerLatencyCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "latency", "--by", "route", "--format", "json"])).rejects.toThrow(/timed out.*--since.*--with-query-string/);
  });

  it("--by app adds no script hint, since no script runs", async () => {
    const failure = new Error("OpenSearch request to logs-cfsyslog-*/_search timed out after 60000ms.");
    searchMock.mockRejectedValueOnce(failure);
    const program = new Command();
    registerLatencyCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "latency", "--format", "json"])).rejects.toBe(failure);
  });

  it("rejects --with-query-string without --by route before any network call", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "latency", "--with-query-string"])).rejects.toThrow(/--with-query-string/);
    expect(searchMock).not.toHaveBeenCalled();
  });

  it("rounds percentiles to 0.1 ms instead of printing raw t-digest floats", async () => {
    searchMock.mockImplementationOnce(async (): Promise<{ totalHits: number; hits: never[]; aggregations: Record<string, unknown> | undefined }> => ({
      totalHits: 0,
      hits: [],
      aggregations: {
        by_bucket: {
          buckets: [{ key: "acme-svc-config", doc_count: 1_000, latency_percentiles: { values: { "50.0": 812.3456789012345, "95.0": 1999.951234567, "99.0": 13.049999 } } }],
        },
      },
    }));
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--format", "json"]);

    const printed = JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""));
    expect(printed).toEqual([{ BUCKET: "acme-svc-config", P50_MS: 812.3, P95_MS: 2000, P99_MS: 13, DOC_COUNT: 1_000 }]);
    logSpy.mockRestore();
  });

  it("--limit reaches the query body", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--limit", "5", "--format", "json"]);

    const call = searchMock.mock.calls[0];
    expect(call).toBeDefined();
    expect(call?.[1].aggs?.by_bucket?.terms?.size).toBe(5);
    logSpy.mockRestore();
  });

  it("--limit 0 requests every bucket", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--limit", "0", "--format", "json"]);

    const call = searchMock.mock.calls[0];
    expect(call).toBeDefined();
    expect(call?.[1].aggs?.by_bucket?.terms?.size).toBe(10_000);
    logSpy.mockRestore();
  });

  it("--app reaches the query body", async () => {
    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--app", "my-app", "--format", "json"]);

    const call = searchMock.mock.calls[0];
    expect(call).toBeDefined();
    expect(
      call?.[1].query?.bool?.filter?.some((clause) => {
        const term = (clause as { term?: { "app_name.keyword"?: string } }).term;
        return term?.["app_name.keyword"] === "my-app";
      }),
    ).toBe(true);
    logSpy.mockRestore();
  });

  it("refuses an answer without the by_bucket aggregation instead of printing no rows", async () => {
    searchMock.mockImplementationOnce(async (): Promise<{ totalHits: number; hits: never[]; aggregations: Record<string, unknown> | undefined }> => ({
      totalHits: 0,
      hits: [],
      aggregations: {},
    }));

    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await expect(program.parseAsync(["node", "cf-log-search", "latency", "--format", "json"])).rejects.toThrow(/no "by_bucket" aggregation/);
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("handles missing percentile values", async () => {
    searchMock.mockImplementationOnce(async (): Promise<{ totalHits: number; hits: never[]; aggregations: Record<string, unknown> | undefined }> => ({
      totalHits: 0,
      hits: [],
      aggregations: {
        by_bucket: {
          buckets: [
            { key: "app1", doc_count: 100, latency_percentiles: { values: { "50.0": 10.0 } } },
            { key: "app2", doc_count: 50 },
            { key: "app3", doc_count: 75, latency_percentiles: { values: {} } },
          ],
        },
      },
    }));

    const program = new Command();
    registerLatencyCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "latency", "--format", "json"]);

    const printed = JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""));
    expect(printed).toEqual([
      { BUCKET: "app1", P50_MS: 10.0, P95_MS: null, P99_MS: null, DOC_COUNT: 100 },
      { BUCKET: "app2", P50_MS: null, P95_MS: null, P99_MS: null, DOC_COUNT: 50 },
      { BUCKET: "app3", P50_MS: null, P95_MS: null, P99_MS: null, DOC_COUNT: 75 },
    ]);
    logSpy.mockRestore();
  });
});
