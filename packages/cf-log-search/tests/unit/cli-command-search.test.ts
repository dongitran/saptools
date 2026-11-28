import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registerSearchCommand } from "../../src/cli/commands/search.js";

interface RawCall {
  readonly path: string;
  readonly method: string;
  readonly body: Record<string, unknown> | undefined;
}

const { rawCalls, rawMock } = vi.hoisted(() => {
  const calls: RawCall[] = [];
  const mock = vi.fn(async (path: string, method: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ path, method, body });
    if (path.includes("/_search/point_in_time")) {
      return { pit_id: "pit-1" };
    }
    if (path === "_search/point_in_time" && method === "DELETE") {
      return { pits: [{ successful: true }] };
    }
    return {
      pit_id: "pit-1",
      hits: {
        total: { value: 1 },
        hits: [{ _id: "abc", _source: { "@timestamp": "2026-09-12T05:00:00.000Z", source_type: "APP/PROC/WEB", app_name: "my-app", msg: "hello" }, sort: [1, 0] }],
      },
    };
  });
  return { rawCalls: calls, rawMock: mock };
});

vi.mock("../../src/cli/client-bootstrap.js", () => ({
  withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
    await work({ raw: rawMock });
  }),
}));

function searchBodies(): Record<string, unknown>[] {
  return rawCalls.filter((call) => call.path.endsWith("_search") && call.body !== undefined).map((call) => call.body ?? {});
}

async function runSearch(args: readonly string[]): Promise<string> {
  const program = new Command();
  registerSearchCommand(program);
  const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await program.parseAsync(["node", "cf-log-search", "search", ...args]);
    return logSpy.mock.calls.map((call) => String(call[0])).join("");
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("search command", () => {
  beforeEach(() => {
    rawCalls.length = 0;
    rawMock.mockClear();
  });

  it("registers with the documented flags and runs without throwing", async () => {
    // Every optional filter flag set at once, so buildSearchQuery's per-field
    // conditional spreads (query-builder.ts is unit-tested for each of these
    // individually already) are each actually wired through from this
    // command's own opts, not just left at their "absent" default.
    const printed = await runSearch([
      "--app",
      "my-app",
      "--log-space",
      "app",
      "--level",
      "error",
      "--logger",
      "remote",
      "--source-type",
      "RTR",
      "--query",
      "connection refused",
      "--vcap-request-id",
      "11111111-1111-4111-8111-111111111111",
      "--correlation-id",
      "22222222-2222-4222-8222-222222222222",
      "--status",
      "500",
      "--since",
      "24h",
      "--until",
      "1h",
      "--format",
      "json",
    ]);

    expect(printed).toContain("hello");
    const query = searchBodies()[0]?.["query"] as { bool: { filter: unknown[]; must: unknown[] } };
    expect(query.bool.filter).toEqual(
      expect.arrayContaining([
        { term: { "app_name.keyword": "my-app" } },
        { term: { "space_name.keyword": "app" } },
        { term: { "level.keyword": "error" } },
        { term: { "logger.keyword": "remote" } },
        { term: { "source_type.keyword": "RTR" } },
        { term: { "vcap_request_id.keyword": "11111111-1111-4111-8111-111111111111" } },
        { term: { "correlation_id.keyword": "22222222-2222-4222-8222-222222222222" } },
        { term: { response_status: 500 } },
      ]),
    );
    expect(query.bool.must).toEqual([{ match: { msg: { query: "connection refused", operator: "and" } } }]);
  });

  it("turns repeated --exclude-logger and --exclude-query flags into must_not clauses", async () => {
    await runSearch(["--level", "error", "--exclude-logger", "metrics-exporter", "--exclude-logger", "audit", "--exclude-query", "export failed", "--format", "json"]);

    const query = searchBodies()[0]?.["query"] as { bool: { must_not: unknown[] } };
    expect(query.bool.must_not).toEqual([
      { terms: { "logger.keyword": ["metrics-exporter", "audit"] } },
      { match: { msg: { query: "export failed", operator: "and" } } },
    ]);
  });

  it("answers a result that fits one page with a single plain search, never opening a Point-in-Time", async () => {
    await runSearch(["--format", "json"]);

    expect(rawCalls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET logs-cfsyslog-*/_search"]);
    expect(rawCalls[0]?.body).toMatchObject({ size: 100, track_total_hits: true, sort: [{ "@timestamp": "desc" }, { _doc: "asc" }] });
  });

  it("asks OpenSearch for only the _source fields a log row is built from", async () => {
    await runSearch(["--format", "json"]);

    const source = rawCalls[0]?.body?.["_source"] as { includes: string[] } | undefined;
    expect(source?.includes).toEqual(expect.arrayContaining(["@timestamp", "source_type", "app_name", "msg", "request", "response_status", "response_time_ms", "trace_id"]));
    expect(source?.includes).not.toContain("x_forwarded_for");
  });

  it("pages through a Point-in-Time when --limit exceeds one page", async () => {
    await runSearch(["--limit", "1200", "--format", "json"]);

    const paths = rawCalls.map((call) => `${call.method} ${call.path}`);
    expect(paths[0]).toBe("POST logs-cfsyslog-*/_search/point_in_time?keep_alive=1m");
    expect(paths.at(-1)).toBe("DELETE _search/point_in_time");
    expect(rawCalls.find((call) => call.path === "_search")?.body?.["_source"]).toEqual(expect.objectContaining({ includes: expect.arrayContaining(["msg"]) }));
  });

  it("rejects a --limit above OpenSearch's result-window ceiling before any network call", async () => {
    const program = new Command();
    registerSearchCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "search", "--limit", "10001"])).rejects.toThrow();
    expect(rawMock).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it.each(["not-a-number", "1e2", "", "50.5", "99", "600", "99999999999999999999"])("rejects --status %j before any network call", async (status) => {
    const program = new Command();
    registerSearchCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "search", "--status", status])).rejects.toThrow(/--status/);
    expect(rawMock).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it("turns --method, --path-prefix and --min-response-ms into router-row filters", async () => {
    await runSearch(["--method", "post", "--path-prefix", "/odata/v4/", "--min-response-ms", "1500.5", "--format", "json"]);

    const query = searchBodies()[0]?.["query"] as { bool: { filter: unknown[] } };
    expect(query.bool.filter).toEqual(
      expect.arrayContaining([
        { term: { "method.keyword": "POST" } },
        { prefix: { "request.keyword": "/odata/v4/" } },
        { range: { response_time_ms: { gte: 1500.5 } } },
      ]),
    );
  });

  it.each([
    ["--method", "GET /x", /--method "GET \/x" is not an HTTP method/],
    ["--path-prefix", "odata/v4", /--path-prefix "odata\/v4" must start with \//],
    ["--min-response-ms", "-5", /--min-response-ms "-5" is not a number of milliseconds/],
    ["--min-response-ms", "1e3", /--min-response-ms "1e3" is not a number of milliseconds/],
    ["--min-response-ms", "fast", /--min-response-ms "fast" is not a number of milliseconds/],
  ])("rejects %s %j before any network call", async (flag, value, message) => {
    const program = new Command();
    registerSearchCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "search", flag, value])).rejects.toThrow(message);
    expect(rawMock).not.toHaveBeenCalled();
  });

  it.each(["100", "599"])("accepts the boundary --status %s", async (status) => {
    await runSearch(["--status", status, "--format", "json"]);

    const query = searchBodies()[0]?.["query"] as { bool: { filter: unknown[] } };
    expect(query.bool.filter).toContainEqual({ term: { response_status: Number(status) } });
  });

  it.each([
    ["--query", "timeout OR refused", /: OR is not an operator here/],
    ["--query", "refused AND db", /: AND is not an operator here/],
    ["--query", "NOT found", /: NOT is not an operator here/],
    ["--exclude-query", "health OR ping", /: OR is not an operator here/],
    ["--query", "error -timeout", /: -timeout is not an operator here/],
    ["--query", "+refused db", /: \+refused is not an operator here/],
    ["--query", "!refused", /: !refused is not an operator here/],
    ["--query", "refused && db", /: && is not an operator here/],
    ["--query", "refused || db", /: \|\| is not an operator here/],
    ["--exclude-query", "health OR ping", /repeat --exclude-query/],
    ["--query", 'metrics -"deadline"', /: -"deadline" is not an operator here/],
    ["--query", "-(deadline)", /: -\(deadline\) is not an operator here/],
    ["--query", "NOT(deadline)", /: NOT\(deadline\) is not an operator here/],
    ["--query", "x(OR y", /: x\(OR is not an operator here/],
    ["--query", "conn*", /wildcard/],
    ["--query", '"conn*"', /wildcard/],
    ["--query", "conn*, retry", /wildcard/],
    ["--exclude-query", "*refused", /wildcard/],
  ])("rejects operator syntax in %s %j, which would otherwise be searched as literal words", async (flag, text, message) => {
    // A standalone OR is just one more required word and `*` is dropped by the analyzer, so these
    // used to come back as a silent empty or partial result rather than what was meant.
    const program = new Command();
    registerSearchCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "search", flag, text])).rejects.toThrow(message);
    expect(rawMock).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it("tells the user to drop a leading sign, which the search ignores, rather than lower-casing it", async () => {
    const program = new Command();
    registerSearchCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "search", "--query", "Unrecognized option -Xmx"])).rejects.toThrow(/drop a leading \+\/-\/!/i);

    errorSpy.mockRestore();
  });

  it.each([
    "not found",
    "SELECT * FROM users",
    "status 403",
    "deadline 🔥 exceeded",
    "🔥",
    "ERROR connecting",
    "ORDER failed",
    "ANDROID NOTICE",
    "card ****1234 declined",
    "2*3",
    "**WARN** disk",
    "exit code -1",
    "re-try failed",
  ])("accepts plain words %j — operators only count as whole words, and a * only next to a word's edge", async (text) => {
    await runSearch(["--query", text, "--format", "json"]);

    const query = searchBodies()[0]?.["query"] as { bool: { must: unknown[] } };
    expect(query.bool.must).toEqual([{ match: { msg: { query: text, operator: "and" } } }]);
  });

  it.each([
    ["--query", "refused", "--query", "db"],
    ["--logger", "audit", "--logger", "remote"],
    ["--app", "a", "--app", "b"],
    ["--status", "500", "--status", "404"],
    ["--log-space", "a", "--log-space", "b"],
    ["--level", "warn", "--level", "warning"],
    ["--source-type", "RTR", "--source-type", "CELL"],
    ["--vcap-request-id", "a", "--vcap-request-id", "b"],
    ["--correlation-id", "a", "--correlation-id=b", undefined],
    ["--since", "24h", "--since", "1h"],
    ["--until", "1h", "--until", "2h"],
    ["--method", "GET", "--method", "POST"],
    ["--path-prefix", "/a", "--path-prefix", "/b"],
    ["--min-response-ms", "100", "--min-response-ms", "200"],
  ])("rejects %s given twice instead of silently keeping only the last value", async (flag, first, again, second) => {
    const program = new Command();
    registerSearchCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    const args = [flag, first, again, second].filter((arg): arg is string => arg !== undefined);
    await expect(program.parseAsync(["node", "cf-log-search", "search", ...args])).rejects.toThrow(/more than once/);
    expect(rawMock).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it.each([
    ["--query", "???"],
    ["--query", "   "],
    ["--query", "²³"],
    ["--exclude-query", "..."],
  ])("rejects %s %j, which has no word to match on, before any network call", async (flag, text) => {
    // Text with no letter or digit analyzes to zero tokens: --query would silently match nothing,
    // --exclude-query would silently exclude nothing.
    const program = new Command();
    registerSearchCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "search", flag, text])).rejects.toThrow(new RegExp(flag));
    expect(rawMock).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it.each(["1e3", "0x10", "5.0", "ten", "-3"])("rejects the --limit %j, which is not a plain positive integer, before any network call", async (limit) => {
    const program = new Command();
    registerSearchCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "search", "--limit", limit])).rejects.toThrow(/integer/);
    expect(rawMock).not.toHaveBeenCalled();
  });

  it("rejects a --limit above search's row ceiling, naming the ceiling, before any network call", async () => {
    // Asking for more than search ever fetches used to be capped silently.
    const program = new Command();
    registerSearchCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "search", "--limit", "5001"])).rejects.toThrow(/--limit 5001 is above search's ceiling of 5000 rows/);
    expect(rawMock).not.toHaveBeenCalled();
  });

  it("accepts a --limit exactly at the ceiling", async () => {
    await runSearch(["--limit", "5000", "--format", "json"]);

    expect(rawCalls.some((call) => call.path.includes("point_in_time"))).toBe(true);
  });

  it("suggests raising --limit only while it is below the ceiling", async () => {
    rawMock.mockImplementationOnce(async (path: string, method: string, body?: Record<string, unknown>) => {
      rawCalls.push({ path, method, body });
      return { hits: { total: { value: 3 }, hits: [{ _id: "a", _source: { source_type: "APP/PROC/WEB", msg: "one" } }] } };
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const program = new Command();
    registerSearchCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await program.parseAsync(["node", "cf-log-search", "search", "--limit", "1", "--format", "json"]);
      expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/showing 1 of 3 matching rows — raise --limit \(up to 5000\)/);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("does not suggest raising --limit when it is already at the ceiling", async () => {
    const original = rawMock.getMockImplementation();
    let served = 0;
    rawMock.mockImplementation(async (path: string, method: string, body?: Record<string, unknown>) => {
      rawCalls.push({ path, method, body });
      if (path.includes("/_search/point_in_time")) {
        return { pit_id: "pit-1" };
      }
      if (method === "DELETE") {
        return { pits: [{ successful: true }] };
      }
      const size = typeof body?.["size"] === "number" ? body["size"] : 0;
      const hits = Array.from({ length: size }, (_unused, index) => ({ _id: `h${String(served + index)}`, _source: { msg: "m" }, sort: [served + index, 0] }));
      served += size;
      return { pit_id: "pit-1", hits: { total: { value: 9_999 }, hits } };
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const program = new Command();
    registerSearchCommand(program);
    try {
      await program.parseAsync(["node", "cf-log-search", "search", "--limit", "5000", "--format", "json"]);
      const stderr = errSpy.mock.calls.map((call) => String(call[0])).join("");
      expect(stderr).toContain("showing 5000 of 9999 matching rows — narrow --since/--until or add filters");
      expect(stderr).not.toContain("raise --limit");
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      if (original !== undefined) {
        rawMock.mockImplementation(original);
      }
    }
  });

  it("rejects a zero or negative --limit", async () => {
    const program = new Command();
    registerSearchCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "search", "--limit", "0"])).rejects.toThrow();

    errorSpy.mockRestore();
  });
});
