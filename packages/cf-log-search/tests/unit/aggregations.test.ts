import { describe, expect, it } from "vitest";

import { extractBuckets, requireAggregation, requireBuckets } from "../../src/aggregations.js";

describe("extractBuckets", () => {
  it("extracts key/doc_count pairs from a real terms-aggregation shape", () => {
    const buckets = extractBuckets({ by_app: { buckets: [{ key: "app-a", doc_count: 10 }, { key: "app-b", doc_count: 3 }] } }, "by_app");
    expect(buckets).toEqual([{ key: "app-a", docCount: 10 }, { key: "app-b", docCount: 3 }]);
  });

  it("returns an empty array when the named aggregation is absent", () => {
    expect(extractBuckets({}, "by_app")).toEqual([]);
    expect(extractBuckets(undefined, "by_app")).toEqual([]);
  });

  it("skips a malformed bucket rather than throwing", () => {
    expect(extractBuckets({ by_app: { buckets: [{ key: 42, doc_count: "not a number" }] } }, "by_app")).toEqual([]);
  });
});

// The commands read an answer without the aggregation they asked for as an error: "(no rows)" would
// claim nothing matched.
describe("requireBuckets", () => {
  it("returns the buckets of the named terms aggregation, an empty one included", () => {
    expect(requireBuckets({ aggregations: { by_app: { buckets: [{ key: "app-a", doc_count: 2 }] } } }, "by_app")).toEqual([{ key: "app-a", docCount: 2 }]);
    expect(requireBuckets({ aggregations: { by_app: { buckets: [] } } }, "by_app")).toEqual([]);
  });

  it.each([{}, { aggregations: {} }, { aggregations: { by_app: {} } }, { aggregations: { by_app: { buckets: "x" } } }, { aggregations: {}, totalShards: 3 }])(
    "refuses %j, which carries no by_app terms aggregation",
    (response) => {
      expect(() => requireBuckets(response, "by_app")).toThrow(/no "by_app" aggregation/);
    },
  );

  it("reads an answer from zero shards as no buckets: the index pattern matched no index, and such an answer has no aggregations", () => {
    expect(requireBuckets({ totalShards: 0 }, "by_app")).toEqual([]);
  });
});

describe("requireAggregation", () => {
  it("returns the named aggregation's buckets and the rows past them", () => {
    expect(requireAggregation({ aggregations: { by_bucket: { buckets: [] } } }, "by_bucket")).toEqual({ buckets: [], otherDocCount: 0 });
    expect(requireAggregation({ aggregations: { by_bucket: { buckets: [], sum_other_doc_count: 12 } } }, "by_bucket").otherDocCount).toBe(12);
    expect(requireAggregation({ totalShards: 0 }, "by_bucket")).toEqual({ buckets: [], otherDocCount: 0 });
  });
});
