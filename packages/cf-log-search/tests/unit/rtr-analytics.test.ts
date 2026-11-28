import { describe, expect, it } from "vitest";

import { buildRtrFilterClauses, routeTermsSource } from "../../src/rtr-analytics.js";

describe("routeTermsSource", () => {
  // Painless cannot run in a unit test, and the e2e fake only emulates it, so an edit that breaks
  // the script (off-by-one substring, inverted ternary, dropped guard, a syntax error) would pass
  // every other test and fail on every real cluster. This literal is the guard: change it only
  // after running `top-routes --since 1h` against a live Cloud Logging instance.
  it("groups by the request path through the live-verified Painless script by default", () => {
    expect(routeTermsSource(false)).toEqual({
      script: {
        lang: "painless",
        source:
          "if (!doc.containsKey('request.keyword') || doc['request.keyword'].size() == 0) { return null; } " +
          "String target = doc['request.keyword'].value; int query = target.indexOf('?'); " +
          "return query < 0 ? target : target.substring(0, query);",
      },
    });
  });

  it("groups by the raw request.keyword field when the query string is kept", () => {
    expect(routeTermsSource(true)).toEqual({ field: "request.keyword" });
  });
});

const NOW = new Date("2026-09-12T06:00:00.000Z");

describe("buildRtrFilterClauses", () => {
  it("always includes the RTR source_type filter", () => {
    const clauses = buildRtrFilterClauses({}, () => NOW);
    expect(clauses).toContainEqual({ term: { "source_type.keyword": "RTR" } });
  });

  it("defaults the time range to --since 1h, same as search/count", () => {
    const clauses = buildRtrFilterClauses({}, () => NOW);
    expect(clauses).toContainEqual({ range: { "@timestamp": { gte: new Date("2026-09-12T05:00:00.000Z").toISOString() } } });
  });

  it("adds an app_name.keyword filter when --app is given", () => {
    const clauses = buildRtrFilterClauses({ app: "acme-svc-config" }, () => NOW);
    expect(clauses).toContainEqual({ term: { "app_name.keyword": "acme-svc-config" } });
  });

  it("omits the app filter when --app is not given", () => {
    const clauses = buildRtrFilterClauses({}, () => NOW);
    expect(clauses.some((clause) => "term" in clause && Object.keys((clause as { term: object }).term)[0] === "app_name.keyword")).toBe(false);
  });
});
