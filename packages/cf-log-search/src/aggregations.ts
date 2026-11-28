import { CfLogSearchError } from "./errors.js";

export interface AggregationBucket {
  readonly key: string;
  readonly docCount: number;
}

/** The parts of a search answer an aggregation is read from. */
export interface AggregationAnswer {
  readonly aggregations?: Readonly<Record<string, unknown>> | undefined;
  /** 0 when the index pattern matched no index: such an answer carries no aggregations at all. */
  readonly totalShards?: number | undefined;
}

export interface BucketAggregation {
  readonly buckets: readonly unknown[];
  /** Rows in values past the requested number of buckets (`sum_other_doc_count`). */
  readonly otherDocCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a standard OpenSearch `terms` aggregation's buckets out of a `SearchResponse.aggregations` object, tolerating an absent or malformed shape. */
export function extractBuckets(aggregations: Record<string, unknown> | undefined, name: string): readonly AggregationBucket[] {
  const aggregation = aggregations?.[name];
  if (!isRecord(aggregation) || !Array.isArray(aggregation["buckets"])) {
    return [];
  }
  const buckets: AggregationBucket[] = [];
  for (const raw of aggregation["buckets"]) {
    if (isRecord(raw) && typeof raw["key"] === "string" && typeof raw["doc_count"] === "number") {
      buckets.push({ key: raw["key"], docCount: raw["doc_count"] });
    }
  }
  return buckets;
}

/**
 * The named aggregation of an answer that was asked for it. An answer that ran
 * on shards but lacks it is not OpenSearch's answer to this query, and reading
 * it as no buckets would print "(no rows)" — a claim that nothing matched. An
 * answer from zero shards is the exception: the index pattern matched no index
 * there, and OpenSearch then sends no aggregations at all.
 */
export function requireAggregation(answer: AggregationAnswer, name: string): BucketAggregation {
  const aggregation = answer.aggregations?.[name];
  const buckets: unknown = isRecord(aggregation) ? aggregation["buckets"] : undefined;
  if (!Array.isArray(buckets)) {
    if (answer.totalShards === 0) {
      return { buckets: [], otherDocCount: 0 };
    }
    throw new CfLogSearchError("OPENSEARCH_REQUEST_FAILED", `OpenSearch's answer has no "${name}" aggregation, so it cannot be read as a result`);
  }
  const other = isRecord(aggregation) ? aggregation["sum_other_doc_count"] : undefined;
  return { buckets, otherDocCount: typeof other === "number" ? other : 0 };
}

/** {@link extractBuckets} for an answer that must carry the aggregation. */
export function requireBuckets(answer: AggregationAnswer, name: string): readonly AggregationBucket[] {
  return extractBuckets({ [name]: requireAggregation(answer, name) }, name);
}
