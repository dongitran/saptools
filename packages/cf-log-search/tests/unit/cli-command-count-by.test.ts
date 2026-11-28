import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registerCountCommand } from "../../src/cli/commands/count.js";

interface SearchBody {
  readonly size?: number;
  readonly query?: { readonly bool?: { readonly filter?: readonly unknown[] } };
  readonly aggs?: Record<string, unknown>;
}

const { countMock, searchMock } = vi.hoisted(() => ({
  countMock: vi.fn(async (): Promise<number> => 0),
  searchMock: vi.fn(async (_index: string, _body: SearchBody): Promise<unknown> => ({
    totalHits: 0,
    hits: [],
    aggregations: {
      by_value: { buckets: [{ key: "acme-svc-config", doc_count: 30 }, { key: "acme-svc-user", doc_count: 12 }], sum_other_doc_count: 0 },
      without_value: { doc_count: 0 },
    },
  })),
}));

vi.mock("../../src/cli/client-bootstrap.js", () => ({
  withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
    await work({ count: countMock, search: searchMock });
  }),
}));

async function runCount(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  const program = new Command();
  registerCountCommand(program);
  const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await program.parseAsync(["node", "cf-log-search", "count", ...args]);
    return { stdout: logSpy.mock.calls.map((call) => String(call[0])).join(""), stderr: errSpy.mock.calls.map((call) => String(call[0])).join("") };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("count --by", () => {
  beforeEach(async () => {
    countMock.mockClear();
    searchMock.mockClear();
    const { withOpenSearchClient } = await import("../../src/cli/client-bootstrap.js");
    vi.mocked(withOpenSearchClient).mockClear();
  });

  it("breaks the matching rows down by one field, with the same filters a plain count uses", async () => {
    const { stdout } = await runCount(["--by", "app", "--level", "error", "--since", "24h", "--format", "json"]);

    expect(JSON.parse(stdout)).toEqual([
      { APP: "acme-svc-config", DOC_COUNT: 30 },
      { APP: "acme-svc-user", DOC_COUNT: 12 },
    ]);
    const body = searchMock.mock.calls[0]?.[1];
    expect(body?.size).toBe(0);
    expect(body?.query?.bool?.filter).toContainEqual({ term: { "level.keyword": "error" } });
    expect(body?.aggs).toEqual({
      by_value: { terms: { field: "app_name.keyword", size: 20 } },
      without_value: { missing: { field: "app_name.keyword" } },
    });
    expect(countMock).not.toHaveBeenCalled();
  });

  it.each([
    ["space", "space_name.keyword", "SPACE"],
    ["level", "level.keyword", "LEVEL"],
    ["logger", "logger.keyword", "LOGGER"],
    ["source-type", "source_type.keyword", "SOURCE_TYPE"],
    ["method", "method.keyword", "METHOD"],
  ])("--by %s groups on %s", async (dimension, field, column) => {
    const { stdout } = await runCount(["--by", dimension, "--format", "json"]);

    expect(searchMock.mock.calls[0]?.[1].aggs).toMatchObject({ by_value: { terms: { field } } });
    expect(Object.keys((JSON.parse(stdout) as Record<string, unknown>[])[0] ?? {})).toEqual([column, "DOC_COUNT"]);
  });

  it("--by status groups on the numeric status and prints each code", async () => {
    searchMock.mockResolvedValueOnce({
      totalHits: 0,
      hits: [],
      aggregations: { by_value: { buckets: [{ key: 500, doc_count: 9 }, { key: 404, doc_count: 3 }], sum_other_doc_count: 0 }, without_value: { doc_count: 0 } },
    });

    const { stdout } = await runCount(["--by", "status", "--format", "json"]);

    expect(searchMock.mock.calls[0]?.[1].aggs).toMatchObject({ by_value: { terms: { field: "response_status" } } });
    expect(JSON.parse(stdout)).toEqual([
      { STATUS: "500", DOC_COUNT: 9 },
      { STATUS: "404", DOC_COUNT: 3 },
    ]);
  });

  it("counts the rows without the field as (none), so the rows add up to the plain count", async () => {
    // Router rows have no level, so a --by level breakdown of a mixed window would otherwise miss them.
    searchMock.mockResolvedValueOnce({
      totalHits: 0,
      hits: [],
      aggregations: { by_value: { buckets: [{ key: "error", doc_count: 4 }], sum_other_doc_count: 0 }, without_value: { doc_count: 7 } },
    });

    const { stdout } = await runCount(["--by", "level", "--format", "json"]);

    // Placed by its count like any other value: here most rows have no level at all.
    expect(JSON.parse(stdout)).toEqual([
      { LEVEL: "(none)", DOC_COUNT: 7 },
      { LEVEL: "error", DOC_COUNT: 4 },
    ]);
  });

  it("lists a value before (none) when both have the same count", async () => {
    searchMock.mockResolvedValueOnce({
      totalHits: 0,
      hits: [],
      aggregations: { by_value: { buckets: [{ key: "error", doc_count: 7 }], sum_other_doc_count: 0 }, without_value: { doc_count: 7 } },
    });

    const { stdout } = await runCount(["--by", "level", "--format", "json"]);

    expect((JSON.parse(stdout) as { LEVEL: string }[]).map((row) => row.LEVEL)).toEqual(["error", "(none)"]);
  });

  it("prints no rows, not an error, when the index pattern matched no index", async () => {
    searchMock.mockResolvedValueOnce({ totalHits: 0, hits: [], totalShards: 0 });

    const { stdout } = await runCount(["--by", "app", "--format", "json"]);

    expect(JSON.parse(stdout)).toEqual([]);
  });

  it("refuses an answer that reached shards but lacks the (none) count, instead of dropping those rows", async () => {
    searchMock.mockResolvedValueOnce({ totalHits: 0, hits: [], totalShards: 4, aggregations: { by_value: { buckets: [], sum_other_doc_count: 0 } } });
    const program = new Command();
    registerCountCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "count", "--by", "app"])).rejects.toThrow(/no "without_value" aggregation/);
  });

  it("does not suggest raising --limit once it is already at its maximum", async () => {
    searchMock.mockResolvedValueOnce({
      totalHits: 0,
      hits: [],
      aggregations: { by_value: { buckets: [{ key: "a", doc_count: 4 }], sum_other_doc_count: 25 }, without_value: { doc_count: 0 } },
    });

    const { stderr } = await runCount(["--by", "app", "--limit", "0"]);

    expect(stderr).toContain("25 more matching rows have other app values");
    expect(stderr).not.toContain("raise --limit");
  });

  it("says how many rows fall in values past --limit", async () => {
    searchMock.mockResolvedValueOnce({
      totalHits: 0,
      hits: [],
      aggregations: { by_value: { buckets: [{ key: "a", doc_count: 4 }], sum_other_doc_count: 25 }, without_value: { doc_count: 0 } },
    });

    const { stderr } = await runCount(["--by", "app", "--limit", "1"]);

    expect(searchMock.mock.calls[0]?.[1].aggs).toMatchObject({ by_value: { terms: { size: 1 } } });
    expect(stderr).toContain("25 more matching rows have other app values — raise --limit to list them");
  });

  it("refuses an answer without the breakdown instead of printing no rows", async () => {
    searchMock.mockResolvedValueOnce({ totalHits: 0, hits: [], totalShards: 4, aggregations: {} });

    const program = new Command();
    registerCountCommand(program);
    await expect(program.parseAsync(["node", "cf-log-search", "count", "--by", "app"])).rejects.toThrow(/no "by_value" aggregation/);
  });

  it.each([
    [["--by", "colour"], /--by must be one of app, space, level, logger, source-type, status, method/],
    [["--format", "json"], /--format, --save and --limit apply only to count --by/],
    [["--save"], /--format, --save and --limit apply only to count --by/],
    [["--limit", "5"], /--format, --save and --limit apply only to count --by/],
    [["--by", "app", "--limit", "10001"], /--limit 10001 is above/],
  ])("rejects %j before any network call", async (args, message) => {
    const program = new Command();
    registerCountCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "count", ...args])).rejects.toThrow(message);
    const { withOpenSearchClient } = await import("../../src/cli/client-bootstrap.js");
    expect(withOpenSearchClient).not.toHaveBeenCalled();
  });
});
