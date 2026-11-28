import type { OpenSearchClient } from "@saptools/core";
import { describe, expect, it, vi } from "vitest";

import { fetchNewestHits, pitSearchAll } from "../../src/pit-pagination.js";

interface FakeState {
  readonly pitOpens: number;
  readonly pitCloses: number;
  readonly searchCalls: Record<string, unknown>[];
}

/**
 * A minimal fake of the `raw()` surface `pitSearchAll` uses — deliberately
 * not the full HTTP-level `fake-opensearch.ts` fixture (that is for e2e; see
 * Task 13), since this module only ever calls `client.raw`, never
 * `client.search`/`count`/`getMapping`.
 */
function fakeClient(pages: readonly { readonly ids: readonly string[]; readonly total: number }[]): { client: OpenSearchClient; state: FakeState } {
  const state: FakeState = { pitOpens: 0, pitCloses: 0, searchCalls: [] };
  let call = 0;
  const client: OpenSearchClient = {
    search: vi.fn(),
    count: vi.fn(),
    getMapping: vi.fn(),
    raw: vi.fn(async (path: string, method: string, body?: Record<string, unknown>) => {
      if (path.includes("/_search/point_in_time")) {
        (state as { pitOpens: number }).pitOpens += 1;
        return { pit_id: "pit-1" };
      }
      if (path === "_search/point_in_time" && method === "DELETE") {
        (state as { pitCloses: number }).pitCloses += 1;
        return { pits: [{ successful: true }] };
      }
      if (path === "_search" && method === "POST") {
        state.searchCalls.push(body ?? {});
        const page = pages[Math.min(call, pages.length - 1)];
        call += 1;
        const ids = page?.ids ?? [];
        return {
          pit_id: "pit-1",
          hits: {
            total: { value: page?.total ?? 0 },
            hits: ids.map((id, index) => ({ _id: id, _source: { n: index }, sort: [Date.now() - index, index] })),
          },
        };
      }
      throw new Error(`unexpected raw() call: ${method} ${path}`);
    }),
  };
  return { client, state };
}

describe("pitSearchAll", () => {
  it("opens a PIT, pages through search_after, and always closes the PIT", async () => {
    const { client, state } = fakeClient([{ ids: ["a", "b"], total: 3 }, { ids: ["c"], total: 3 }]);

    const result = await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 2, 100);

    expect(result.hits.map((hit) => hit.id)).toEqual(["a", "b", "c"]);
    expect(result.totalHits).toBe(3);
    expect(result.truncated).toBe(false);
    expect(state.pitOpens).toBe(1);
    expect(state.pitCloses).toBe(1);
  });

  it("closes the PIT even when a search page throws", async () => {
    const client: OpenSearchClient = {
      search: vi.fn(),
      count: vi.fn(),
      getMapping: vi.fn(),
      raw: vi.fn(async (path: string, method: string) => {
        if (path.includes("/_search/point_in_time")) {
          return { pit_id: "pit-1" };
        }
        if (path === "_search/point_in_time" && method === "DELETE") {
          return { pits: [{ successful: true }] };
        }
        throw new Error("boom");
      }),
    };

    await expect(pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 10, 100)).rejects.toThrow("boom");
    expect(client.raw).toHaveBeenCalledWith("_search/point_in_time", "DELETE", { pit_id: ["pit-1"] }, expect.any(AbortSignal));
  });

  it("reports truncated once maxTotal is reached before the query is exhausted", async () => {
    const { client } = fakeClient([{ ids: ["a", "b"], total: 10_000 }, { ids: ["c", "d"], total: 10_000 }]);

    const result = await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 2, 3);

    expect(result.truncated).toBe(true);
    expect(result.hits.length).toBe(3);
  });

  it("sorts by [@timestamp desc, _doc asc] and requests track_total_hits on every page", async () => {
    const { client, state } = fakeClient([{ ids: ["a"], total: 1 }]);

    await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 10, 100);

    expect(state.searchCalls[0]).toMatchObject({
      sort: [{ "@timestamp": "desc" }, { _doc: "asc" }],
      track_total_hits: true,
    });
  });

  it("closes the Point-in-Time by the newest id OpenSearch handed back, with its own deadline", async () => {
    // A PIT id can change from one page to the next; closing the first one could leave the live one open.
    const closes: { body: Record<string, unknown> | undefined; signal: AbortSignal | undefined }[] = [];
    let page = 0;
    const client: OpenSearchClient = {
      search: vi.fn(),
      count: vi.fn(),
      getMapping: vi.fn(),
      raw: vi.fn(async (path: string, method: string, body?: Record<string, unknown>, signal?: AbortSignal) => {
        if (path.includes("/_search/point_in_time")) {
          return { pit_id: "pit-1" };
        }
        if (method === "DELETE") {
          closes.push({ body, signal });
          return { pits: [{ successful: true }] };
        }
        page += 1;
        return { pit_id: `pit-${String(page + 1)}`, hits: { total: { value: 3 }, hits: [{ _id: `h${String(page)}`, _source: {}, sort: [page, page] }] } };
      }),
    };

    await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 1, 100);

    expect(closes).toHaveLength(1);
    expect(closes[0]?.body).toEqual({ pit_id: ["pit-4"] });
    expect(closes[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws a clear error when OpenSearch does not return a pit_id", async () => {
    const client: OpenSearchClient = {
      search: vi.fn(),
      count: vi.fn(),
      getMapping: vi.fn(),
      raw: vi.fn(async () => ({})),
    };

    await expect(pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 10, 100)).rejects.toThrow(/did not return a pit_id/);
  });

  it("stops on an empty first page without erroring", async () => {
    const { client } = fakeClient([{ ids: [], total: 0 }]);
    const result = await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 10, 100);
    expect(result.hits).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("asks the last page for only the hits still needed, not a full page", async () => {
    // A --limit just over one page used to pull a whole second page through the proxy to keep a single hit of it.
    const { client, state } = fakeClient([{ ids: ["a", "b"], total: 10 }, { ids: ["c"], total: 10 }]);

    await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 2, 3);

    expect(state.searchCalls.map((body) => body["size"])).toEqual([2, 1]);
  });

  it("stops as soon as every matching hit is in, without asking for an empty next page", async () => {
    const { client, state } = fakeClient([{ ids: ["a", "b"], total: 2 }, { ids: [], total: 2 }]);

    const result = await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 2, 5);

    expect(state.searchCalls).toHaveLength(1);
    expect(result).toMatchObject({ totalHits: 2, truncated: false });
  });

  it("is not truncated when maxTotal is reached exactly at the last matching hit", async () => {
    // An exact --limit fit used to print "showing N of N matching rows".
    const { client } = fakeClient([{ ids: ["a", "b"], total: 4 }, { ids: ["c", "d"], total: 4 }]);

    const result = await pitSearchAll(client, "logs-cfsyslog-*", { match_all: {} }, 2, 4);

    expect(result.hits.map((hit) => hit.id)).toEqual(["a", "b", "c", "d"]);
    expect(result.truncated).toBe(false);
  });
});

describe("fetchNewestHits", () => {
  function plainSearchClient(response: unknown): { client: OpenSearchClient; calls: { path: string; method: string; body: Record<string, unknown> | undefined }[] } {
    const calls: { path: string; method: string; body: Record<string, unknown> | undefined }[] = [];
    const client: OpenSearchClient = {
      search: vi.fn(),
      count: vi.fn(),
      getMapping: vi.fn(),
      raw: vi.fn(async (path: string, method: string, body?: Record<string, unknown>) => {
        calls.push({ path, method, body });
        return response;
      }),
    };
    return { client, calls };
  }

  it("answers with one plain newest-first search when maxTotal fits a single page", async () => {
    const { client, calls } = plainSearchClient({ hits: { total: { value: 2 }, hits: [{ _id: "a", _source: { n: 1 } }, { _id: "b", _source: { n: 2 } }] } });

    const result = await fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 500, maxTotal: 100 });

    expect(calls).toEqual([
      {
        path: "logs-cfsyslog-*/_search",
        method: "GET",
        body: { size: 100, query: { match_all: {} }, sort: [{ "@timestamp": "desc" }, { _doc: "asc" }], track_total_hits: true },
      },
    ]);
    expect(result).toEqual({ hits: [{ id: "a", source: { n: 1 } }, { id: "b", source: { n: 2 } }], totalHits: 2, truncated: false });
  });

  it("still answers with one plain search when maxTotal is exactly one page", async () => {
    const { client, calls } = plainSearchClient({ hits: { total: { value: 0 }, hits: [] } });

    await fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 500, maxTotal: 500 });

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET logs-cfsyslog-*/_search"]);
    expect(calls[0]?.body?.["size"]).toBe(500);
  });

  it("reports a single-page answer as truncated when more documents match than were returned", async () => {
    const { client } = plainSearchClient({ hits: { total: { value: 5_000 }, hits: [{ _id: "a", _source: {} }] } });

    const result = await fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 500, maxTotal: 1 });

    expect(result.totalHits).toBe(5_000);
    expect(result.truncated).toBe(true);
  });

  it("restricts _source to sourceIncludes on the single-page search", async () => {
    const { client, calls } = plainSearchClient({ hits: { total: { value: 0 }, hits: [] } });

    await fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 500, maxTotal: 10, sourceIncludes: ["@timestamp", "msg"] });

    expect(calls[0]?.body?.["_source"]).toEqual({ includes: ["@timestamp", "msg"] });
  });

  it("throws a clear error on a malformed single-page response", async () => {
    const { client } = plainSearchClient("not json");

    await expect(fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 500, maxTotal: 10 })).rejects.toThrow(/unexpected response shape/);
  });

  it("refuses an answer without a hits block instead of reading it as no rows", async () => {
    const { client } = plainSearchClient({ took: 3, timed_out: false });

    await expect(fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 500, maxTotal: 10 })).rejects.toThrow(/unexpected response shape/);
  });

  it("keeps a hit that came back without _source, as an empty source", async () => {
    const { client } = plainSearchClient({ hits: { total: { value: 1 }, hits: [{ _id: "a" }] } });

    const result = await fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 500, maxTotal: 10 });

    expect(result.hits).toEqual([{ id: "a", source: {} }]);
  });

  it("pages through a Point-in-Time with sourceIncludes on every page when maxTotal exceeds one page", async () => {
    const { client, state } = fakeClient([{ ids: ["a", "b"], total: 3 }, { ids: ["c"], total: 3 }]);

    const result = await fetchNewestHits(client, "logs-cfsyslog-*", { match_all: {} }, { pageSize: 2, maxTotal: 100, sourceIncludes: ["msg"] });

    expect(result.hits.map((hit) => hit.id)).toEqual(["a", "b", "c"]);
    expect(state.pitOpens).toBe(1);
    expect(state.pitCloses).toBe(1);
    expect(state.searchCalls.map((body) => body["_source"])).toEqual([{ includes: ["msg"] }, { includes: ["msg"] }]);
  });
});
