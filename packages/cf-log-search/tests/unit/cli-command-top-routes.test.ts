import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registerTopRoutesCommand } from "../../src/cli/commands/top-routes.js";

interface SearchBody {
  readonly aggs?: {
    readonly by_route?: {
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
    aggregations: { by_route: { buckets: [{ key: "/SystemConfigService/getBrokerConfig()", doc_count: 1_292_806 }] } },
  }),
);

vi.mock("../../src/cli/client-bootstrap.js", () => ({
  withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
    await work({ search: searchMock });
  }),
}));

describe("top-routes command", () => {
  beforeEach(() => {
    searchMock.mockClear();
  });

  it("prints routes ranked by request count", async () => {
    const program = new Command();
    registerTopRoutesCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"]);

    const printed = JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""));
    expect(printed).toEqual([{ ROUTE: "/SystemConfigService/getBrokerConfig()", DOC_COUNT: 1_292_806 }]);
    logSpy.mockRestore();
  });

  it("groups by request path, not by the raw request with its query string", async () => {
    // `request` is the full request target: grouping on request.keyword directly ranked every OData
    // $filter/$select variant as its own route (verified live: a very large number of distinct values).
    const program = new Command();
    registerTopRoutesCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"]);

    const terms = searchMock.mock.calls[0]?.[1].aggs?.by_route?.terms;
    expect(terms?.field).toBeUndefined();
    expect(terms?.script?.lang).toBe("painless");
    expect(terms?.script?.source).toContain("request.keyword");
    logSpy.mockRestore();
  });

  it("--with-query-string groups by the raw request.keyword field instead", async () => {
    const program = new Command();
    registerTopRoutesCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "top-routes", "--with-query-string", "--format", "json"]);

    const terms = searchMock.mock.calls[0]?.[1].aggs?.by_route?.terms;
    expect(terms?.field).toBe("request.keyword");
    expect(terms?.script).toBeUndefined();
    logSpy.mockRestore();
  });

  it("points a cluster's script rejection at --with-query-string", async () => {
    searchMock.mockRejectedValueOnce(new Error('OpenSearch request to logs-cfsyslog-*/_search failed: HTTP 400 {"error":{"reason":"cannot execute [inline] scripts"}}'));
    const program = new Command();
    registerTopRoutesCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"])).rejects.toThrow(/cannot execute \[inline\] scripts.*--with-query-string/);
  });

  it("passes any other failure through untouched, so an auth rejection can still be retried", async () => {
    const rejection = new Error("OpenSearch request to logs-cfsyslog-*/_search failed: HTTP 401 unauthorized");
    searchMock.mockRejectedValueOnce(rejection);
    const program = new Command();
    registerTopRoutesCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"])).rejects.toBe(rejection);
  });

  it("adds no script hint when --with-query-string already avoids the script", async () => {
    const failure = new Error("OpenSearch request to logs-cfsyslog-*/_search timed out after 60000ms.");
    searchMock.mockRejectedValueOnce(failure);
    const program = new Command();
    registerTopRoutesCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "top-routes", "--with-query-string", "--format", "json"])).rejects.toBe(failure);
  });

  it("--limit reaches the query body", async () => {
    const program = new Command();
    registerTopRoutesCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "top-routes", "--limit", "5", "--format", "json"]);

    const call = searchMock.mock.calls[0];
    expect(call).toBeDefined();
    expect(call?.[1].aggs?.by_route?.terms?.size).toBe(5);
    logSpy.mockRestore();
  });

  it("--app reaches the query body", async () => {
    const program = new Command();
    registerTopRoutesCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "top-routes", "--app", "my-app", "--format", "json"]);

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
});
