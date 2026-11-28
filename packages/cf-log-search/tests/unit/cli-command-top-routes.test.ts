import { OpenSearchRequestError } from "@saptools/core";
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

  it("points a cluster's script rejection at --with-query-string, keeping its HTTP status", async () => {
    searchMock.mockRejectedValueOnce(
      new OpenSearchRequestError('OpenSearch request to logs-cfsyslog-*/_search failed: HTTP 400 {"error":{"reason":"cannot execute [inline] scripts"}}', { status: 400 }),
    );
    const program = new Command();
    registerTopRoutesCommand(program);

    const failure = program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"]);

    await expect(failure).rejects.toThrow(/cannot execute \[inline\] scripts.*--with-query-string/);
    await expect(failure).rejects.toMatchObject({ status: 400 });
    // Narrowing the window cannot help a cluster that refuses scripts outright.
    await expect(failure).rejects.not.toThrow(/--since/);
  });

  it.each([
    ["an HTML error page", 401, "<html><script>window.location='/login'</script></html>"],
    ["a JSON body that merely mentions the word", 403, '{"error":"no permissions for the description of this index"}'],
    ["a body that even carries a script error type", 401, '{"error":{"type":"script_exception","reason":"login required"}}'],
    ["a body that mentions a timeout", 403, '{"error":"session timed out, sign in again"}'],
  ])("passes an auth rejection with %s through untouched, so the stale credential is still refreshed", async (_label, status, body) => {
    const rejection = new OpenSearchRequestError(`OpenSearch request to logs-cfsyslog-*/_search failed: HTTP ${String(status)} ${body}`, { status });
    searchMock.mockRejectedValueOnce(rejection);
    const program = new Command();
    registerTopRoutesCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"])).rejects.toBe(rejection);
  });

  it("adds no script hint to a non-auth error page that merely contains a <script> tag", async () => {
    const failure = new OpenSearchRequestError("OpenSearch request to logs-cfsyslog-*/_search failed: HTTP 502 <html><script>retry()</script></html>", { status: 502 });
    searchMock.mockRejectedValueOnce(failure);
    const program = new Command();
    registerTopRoutesCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"])).rejects.toBe(failure);
  });

  it("recognizes OpenSearch's refusal of a script context as a script failure", async () => {
    searchMock.mockRejectedValueOnce(
      new OpenSearchRequestError('OpenSearch request to logs-cfsyslog-*/_search failed: HTTP 400 {"error":{"reason":"cannot execute scripts using [aggs] context"}}', { status: 400 }),
    );
    const program = new Command();
    registerTopRoutesCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"])).rejects.toThrow(/--with-query-string/);
  });

  it("points a gateway timeout of the route script at a narrower window or --with-query-string", async () => {
    searchMock.mockRejectedValueOnce(new OpenSearchRequestError("OpenSearch request to logs-cfsyslog-*/_search failed: HTTP 504 Gateway Time-out", { status: 504 }));
    const program = new Command();
    registerTopRoutesCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "top-routes", "--format", "json"])).rejects.toThrow(/Gateway Time-out.*--since.*--with-query-string/);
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
