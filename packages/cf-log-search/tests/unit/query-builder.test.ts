import { describe, expect, it } from "vitest";

import { buildSearchQuery, resolveTimeBound, resolveTimeRange } from "../../src/query-builder.js";

const NOW = new Date("2026-09-12T06:00:00.000Z");

describe("resolveTimeBound", () => {
  it("resolves a relative duration against the given 'now'", () => {
    expect(resolveTimeBound("1h", "--since", NOW)).toBe(new Date("2026-09-12T05:00:00.000Z").toISOString());
  });

  it("passes an absolute ISO instant through verbatim, not round-tripped through Date", () => {
    expect(resolveTimeBound("2026-09-01T00:00:00.123456789Z", "--since", NOW)).toBe("2026-09-01T00:00:00.123456789Z");
  });

  it("rejects an invalid day-of-month that Date.parse would silently roll over", () => {
    // Date.parse("2026-02-30") rolls forward to March 2 — OpenSearch's strict_date_optional_time rejects it outright.
    expect(() => resolveTimeBound("2026-02-30", "--since", NOW)).toThrow(/invalid day/);
  });

  it("rejects an invalid month", () => {
    expect(() => resolveTimeBound("2026-13-01", "--since", NOW)).toThrow(/invalid month/);
  });

  it("accepts February 29 on a leap year and rejects it on a non-leap year", () => {
    expect(() => resolveTimeBound("2028-02-29", "--since", NOW)).not.toThrow();
    expect(() => resolveTimeBound("2026-02-29", "--since", NOW)).toThrow(/invalid day/);
  });

  it("rejects garbage input with the flag name in the message", () => {
    expect(() => resolveTimeBound("garbage", "--until", NOW)).toThrow(/--until "garbage"/);
  });

  it("returns undefined when the value itself is undefined", () => {
    expect(resolveTimeBound(undefined, "--since", NOW)).toBeUndefined();
  });

  // OpenSearch fills a missing time, fraction or offset in itself — rounding an `lte` bound up to the
  // end of the day or second — and reads a value without an offset as UTC. Sending an exact instant
  // keeps the window the server applies identical to the one this CLI validated.
  it("sends a date-only value as that day's midnight UTC", () => {
    expect(resolveTimeBound("2026-09-12", "--until", NOW)).toBe("2026-09-12T00:00:00.000Z");
  });

  it("reads a value without an offset as UTC and spells the fraction out", () => {
    expect(resolveTimeBound("2026-09-12T05:30:00", "--until", NOW)).toBe("2026-09-12T05:30:00.000Z");
  });

  it("accepts a time of day without seconds and spells them out", () => {
    expect(resolveTimeBound("2026-09-12T10:00", "--since", NOW)).toBe("2026-09-12T10:00:00.000Z");
    expect(resolveTimeBound("2026-09-12T10:00+05:30", "--since", NOW)).toBe("2026-09-12T10:00:00.000+05:30");
  });

  it("keeps an explicit offset and fraction exactly as typed", () => {
    expect(resolveTimeBound("2026-09-12T12:00:00+07:00", "--since", NOW)).toBe("2026-09-12T12:00:00.000+07:00");
    expect(resolveTimeBound("2026-09-12T12:00:00.5-0130", "--since", NOW)).toBe("2026-09-12T12:00:00.5-0130");
  });

  it.each(["2026-09-12T24:00:00Z", "2026-09-12T23:60:00Z", "2026-09-12T23:59:60Z"])("rejects the out-of-range time in %j", (value) => {
    // Date.parse reads T24:00 as the next midnight; OpenSearch rejects it.
    expect(() => resolveTimeBound(value, "--since", NOW)).toThrow(/invalid time of day/);
  });

  it("rejects a fraction finer than nanoseconds, which OpenSearch cannot parse", () => {
    expect(() => resolveTimeBound("2026-09-12T10:00:00.1234567890Z", "--since", NOW)).toThrow(/not a recognized/);
    expect(resolveTimeBound("2026-09-12T10:00:00.123456789Z", "--since", NOW)).toBe("2026-09-12T10:00:00.123456789Z");
  });

  it.each(["2026-09-12T10:00:00+19:00", "2026-09-12T10:00:00-05:60"])("rejects the out-of-range UTC offset in %j", (value) => {
    expect(() => resolveTimeBound(value, "--since", NOW)).toThrow(/invalid UTC offset/);
  });
});

describe("resolveTimeRange", () => {
  it("defaults --since to 1h when neither is given", () => {
    const range = resolveTimeRange(undefined, undefined, () => NOW);
    expect(range).toEqual({ gte: new Date("2026-09-12T05:00:00.000Z").toISOString() });
  });

  it("throws when --since is later than --until", () => {
    expect(() => resolveTimeRange("2026-09-12T05:00:00Z", "2026-09-12T04:00:00Z", () => NOW)).toThrow(
      /--since .* is later than --until/,
    );
  });

  it("compares values without an offset in UTC, as OpenSearch reads them, whatever the local time zone", () => {
    const zone = process.env["TZ"];
    process.env["TZ"] = "Asia/Bangkok";
    try {
      expect(() => resolveTimeRange("2026-09-12T05:00:00", "2026-09-12T01:00:00Z", () => NOW)).toThrow(/later than --until/);
      expect(resolveTimeRange("2026-09-12T01:00:00", "2026-09-12T05:00:00Z", () => NOW)).toEqual({
        gte: "2026-09-12T01:00:00.000Z",
        lte: "2026-09-12T05:00:00.000Z",
      });
    } finally {
      if (zone === undefined) {
        Reflect.deleteProperty(process.env, "TZ");
      } else {
        process.env["TZ"] = zone;
      }
    }
  });

  it("rejects a date-only --until equal to --since and says how to cover the whole day", () => {
    expect(() => resolveTimeRange("2026-09-11", "2026-09-11", () => NOW)).toThrow(/same instant.*date-only --until is the start of that day/);
    expect(() => resolveTimeRange("2026-09-11T00:00:00Z", "2026-09-11", () => NOW)).toThrow(/date-only --until/);
  });

  it("accepts one exact instant as a window, since --until is inclusive", () => {
    // Pasting one row's timestamp into both bounds finds the rows stamped exactly then.
    expect(resolveTimeRange("2026-09-12T05:00:00.123Z", "2026-09-12T05:00:00.123Z", () => NOW)).toEqual({
      gte: "2026-09-12T05:00:00.123Z",
      lte: "2026-09-12T05:00:00.123Z",
    });
  });

  it("orders bounds exactly, beyond what a floating-point millisecond holds", () => {
    expect(() => resolveTimeRange("2026-09-12T10:00:00.999999999Z", "2026-09-12T10:00:01Z", () => NOW)).not.toThrow();
    expect(() => resolveTimeRange("2026-09-12T10:00:00.000000002Z", "2026-09-12T10:00:00.000000001Z", () => NOW)).toThrow(/later than --until/);
  });

  it("orders years before 0100 as the years they are", () => {
    // Date.UTC reads a two-digit year as 19xx.
    expect(() => resolveTimeRange("0099-01-01", "0100-01-01", () => NOW)).not.toThrow();
  });

  it("blames the default --since, not the user, when only --until was given and it is older", () => {
    expect(() => resolveTimeRange(undefined, "2026-09-12T01:00:00Z", () => NOW)).toThrow(/--until .* is earlier than the default --since 1h .*pass --since/);
  });
});

describe("buildSearchQuery", () => {
  it("builds a bool query with a time-range filter and no other filters", () => {
    const query = buildSearchQuery({}, () => NOW);
    expect(query).toEqual({ bool: { filter: [{ range: { "@timestamp": { gte: new Date("2026-09-12T05:00:00.000Z").toISOString() } } }] } });
  });

  it("adds a term filter on the .keyword sub-field for app/space/level/sourceType", () => {
    const query = buildSearchQuery({ app: "acme-svc-config", space: "app", level: "error", sourceType: "RTR" }, () => NOW) as { bool: { filter: unknown[] } };
    expect(query.bool.filter).toContainEqual({ term: { "app_name.keyword": "acme-svc-config" } });
    expect(query.bool.filter).toContainEqual({ term: { "space_name.keyword": "app" } });
    expect(query.bool.filter).toContainEqual({ term: { "level.keyword": "error" } });
    expect(query.bool.filter).toContainEqual({ term: { "source_type.keyword": "RTR" } });
  });

  it("filters on vcap_request_id.keyword and correlation_id.keyword exactly, never analyzed text", () => {
    const query = buildSearchQuery({ vcapRequestId: "11111111-1111-4111-8111-111111111111", correlationId: "22222222-2222-4222-8222-222222222222" }, () => NOW) as {
      bool: { filter: unknown[] };
    };
    expect(query.bool.filter).toContainEqual({ term: { "vcap_request_id.keyword": "11111111-1111-4111-8111-111111111111" } });
    expect(query.bool.filter).toContainEqual({ term: { "correlation_id.keyword": "22222222-2222-4222-8222-222222222222" } });
  });

  it("filters router rows by method, request path prefix and minimum response time", () => {
    const query = buildSearchQuery({ method: "POST", pathPrefix: "/odata/v4/", minResponseMs: 1500 }, () => NOW) as { bool: { filter: unknown[] } };
    expect(query.bool.filter).toEqual(
      expect.arrayContaining([
        { term: { "method.keyword": "POST" } },
        { prefix: { "request.keyword": "/odata/v4/" } },
        { range: { response_time_ms: { gte: 1500 } } },
      ]),
    );
  });

  it("filters response_status as a numeric term, not a string", () => {
    const query = buildSearchQuery({ status: 500 }, () => NOW) as { bool: { filter: unknown[] } };
    expect(query.bool.filter).toContainEqual({ term: { response_status: 500 } });
  });

  it("requires every word of --query to appear in msg, under must, not filter", () => {
    // A bare `match` ORs the words, and rows are sorted by time rather than score, so any row
    // holding any single word ("to", "the") matched — verified live: a multi-word error message
    // matched far more rows than the ones that actually contain it.
    const query = buildSearchQuery({ query: "connection refused" }, () => NOW) as { bool: { must: unknown[] } };
    expect(query.bool.must).toEqual([{ match: { msg: { query: "connection refused", operator: "and" } } }]);
  });

  it("ignores a whitespace-only --query instead of matching nothing", () => {
    const query = buildSearchQuery({ query: "   " }, () => NOW) as { bool: Record<string, unknown> };
    expect(query.bool["must"]).toBeUndefined();
  });

  it("filters on logger.keyword exactly for --logger", () => {
    const query = buildSearchQuery({ logger: "metrics-exporter" }, () => NOW) as { bool: { filter: unknown[] } };
    expect(query.bool.filter).toContainEqual({ term: { "logger.keyword": "metrics-exporter" } });
  });

  it("drops every excluded logger with one must_not terms clause", () => {
    const query = buildSearchQuery({ excludeLoggers: ["metrics-exporter", "audit"] }, () => NOW) as { bool: { must_not: unknown[] } };
    expect(query.bool.must_not).toEqual([{ terms: { "logger.keyword": ["metrics-exporter", "audit"] } }]);
  });

  it("drops rows containing every word of an excluded query, one must_not clause per text", () => {
    const query = buildSearchQuery({ excludeQueries: ["export failed", "favicon"] }, () => NOW) as { bool: { must_not: unknown[] } };
    expect(query.bool.must_not).toEqual([
      { match: { msg: { query: "export failed", operator: "and" } } },
      { match: { msg: { query: "favicon", operator: "and" } } },
    ]);
  });

  it("adds no must_not clause for empty exclusion lists or blank excluded texts", () => {
    const query = buildSearchQuery({ excludeLoggers: [], excludeQueries: ["  "] }, () => NOW) as { bool: Record<string, unknown> };
    expect(query.bool["must_not"]).toBeUndefined();
  });
});
