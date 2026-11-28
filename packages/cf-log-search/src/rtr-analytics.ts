import { CfLogSearchError, errorMessage } from "./errors.js";
import { resolveTimeRange } from "./query-builder.js";

export interface RtrAnalyticsFilters {
  readonly app?: string;
  readonly since?: string;
  readonly until?: string;
}

/**
 * Painless that buckets an RTR row by its request path, the query string
 * cut off. `request` is the raw request target (path and query), so a terms
 * aggregation on `request.keyword` ranks every distinct OData
 * `$filter`/`$select`/`$top` combination as its own route — verified live:
 * a very large number of distinct values, and one of the busiest endpoints
 * missing from the top 20 because no single variant of it was frequent
 * enough. `request.keyword` carries no `ignore_above` in any backing-index
 * generation checked, so long OData targets still get a bucket. The script
 * costs more on the cluster than a plain field terms aggregation but stayed
 * well inside the request timeout over windows of several weeks.
 * `containsKey` guards an index generation without a `request.keyword`
 * mapping, where `doc[...]` would throw.
 *
 * No test can run Painless: after editing this, run `top-routes --since 1h`
 * against a live Cloud Logging instance before updating the unit test that
 * pins the exact text.
 */
export const ROUTE_PATH_SCRIPT =
  "if (!doc.containsKey('request.keyword') || doc['request.keyword'].size() == 0) { return null; } " +
  "String target = doc['request.keyword'].value; int query = target.indexOf('?'); " +
  "return query < 0 ? target : target.substring(0, query);";

/** The terms-aggregation source for a route bucket: the request path by default, or the raw request (path + query string) when `withQueryString` is set. */
export function routeTermsSource(withQueryString: boolean): Record<string, unknown> {
  if (withQueryString) {
    return { field: "request.keyword" };
  }
  return { script: { lang: "painless", source: ROUTE_PATH_SCRIPT } };
}

/**
 * Runs a route aggregation and, when it used the route-path script, points a
 * script rejection or a timeout at the ways around it: an instance can
 * disallow inline scripts, and a very long window costs the script more than
 * a plain field aggregation. Any other failure — an auth rejection the
 * client retries on included — passes through untouched.
 */
export async function withRouteScriptHint<T>(usesScript: boolean, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const message = errorMessage(error);
    if (!usesScript || !/script|timed out/i.test(message)) {
      throw error;
    }
    throw new CfLogSearchError(
      "OPENSEARCH_REQUEST_FAILED",
      `${message} — grouping routes by request path runs a Painless script on the cluster: narrow --since/--until, or pass --with-query-string to group by the raw request field instead.`,
      { cause: error },
    );
  }
}

/**
 * The filter clauses every RTR-analytics command (`errors`, `latency`,
 * `top-routes`) shares: always scoped to `source_type: RTR` (these commands
 * are meaningless on APP-log rows, which have no `response_status`/
 * `response_time_ms`), the same default-1h time range as `search`/`count`,
 * and an optional `app_name.keyword` filter. Three call sites — this repo's
 * Rule of Three — is why this is a shared helper rather than copied a third
 * time (contrast with Phase 1's `apps`/`sources`, which stayed at two).
 */
export function buildRtrFilterClauses(filters: RtrAnalyticsFilters, now: () => Date = () => new Date()): Record<string, unknown>[] {
  const clauses: Record<string, unknown>[] = [{ term: { "source_type.keyword": "RTR" } }];
  const range = resolveTimeRange(filters.since, filters.until, now);
  if (range !== undefined) {
    clauses.push({ range: { "@timestamp": range } });
  }
  if (filters.app !== undefined) {
    clauses.push({ term: { "app_name.keyword": filters.app } });
  }
  return clauses;
}
