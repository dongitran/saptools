import type { Command } from "commander";

import { DEFAULT_INDEX_PATTERN } from "../../config.js";
import { CfLogSearchError } from "../../errors.js";
import { buildRtrFilterClauses, routeTermsSource } from "../../rtr-analytics.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { LatencyOpts } from "../commandTypes.js";
import { emitRows, parseFormat, parseNonNegativeIntOption } from "../output.js";
import { withRouteScriptHint } from "../route-script-hint.js";
import { withCredentialOptions, withFormatOption, withSaveOption, withTargetOptions, withTimeRangeOptions } from "../shared-options.js";

const ALL_BUCKETS_TERMS_SIZE = 10_000;
const DEFAULT_LATENCY_LIMIT = 20;
const PERCENTS = [50, 95, 99];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bucketSource(opts: LatencyOpts): Record<string, unknown> {
  return opts.by === "route" ? routeTermsSource(opts.withQueryString) : { field: "app_name.keyword" };
}

function parseByOption(value: string): "app" | "route" {
  if (value !== "app" && value !== "route") {
    throw new Error(`--by must be "app" or "route", got "${value}"`);
  }
  return value;
}

interface LatencyRow {
  readonly BUCKET: string;
  readonly P50_MS: number | null;
  readonly P95_MS: number | null;
  readonly P99_MS: number | null;
  readonly DOC_COUNT: number;
}

/** Percentiles are t-digest estimates, so they are rounded to the precision the RTR row summary in `search`'s message column shows; any digit beyond it is estimator noise. */
function readPercentile(values: Record<string, unknown>, key: string): number | null {
  const value = values[key];
  return typeof value === "number" ? Math.round(value * 10) / 10 : null;
}

function parseLatencyBuckets(aggregations: Record<string, unknown> | undefined): readonly LatencyRow[] {
  const byBucket = aggregations?.["by_bucket"];
  if (!isRecord(byBucket) || !Array.isArray(byBucket["buckets"])) {
    return [];
  }
  const rows: LatencyRow[] = [];
  for (const bucket of byBucket["buckets"]) {
    if (!isRecord(bucket) || typeof bucket["key"] !== "string" || typeof bucket["doc_count"] !== "number") {
      continue;
    }
    const percentiles = bucket["latency_percentiles"];
    const values = isRecord(percentiles) && isRecord(percentiles["values"]) ? percentiles["values"] : {};
    rows.push({
      BUCKET: bucket["key"],
      P50_MS: readPercentile(values, "50.0"),
      P95_MS: readPercentile(values, "95.0"),
      P99_MS: readPercentile(values, "99.0"),
      DOC_COUNT: bucket["doc_count"],
    });
  }
  return rows;
}

async function runLatency(opts: LatencyOpts): Promise<void> {
  const format = parseFormat(opts.format);
  if (opts.withQueryString && opts.by !== "route") {
    throw new CfLogSearchError("CONFIG", "--with-query-string only applies to --by route");
  }
  await withOpenSearchClient(opts, async (client) => {
    const clauses = buildRtrFilterClauses({
      ...(opts.app === undefined ? {} : { app: opts.app }),
      ...(opts.since === undefined ? {} : { since: opts.since }),
      ...(opts.until === undefined ? {} : { until: opts.until }),
    });
    const size = opts.limit === 0 ? ALL_BUCKETS_TERMS_SIZE : Math.min(opts.limit, ALL_BUCKETS_TERMS_SIZE);
    const usesRouteScript = opts.by === "route" && !opts.withQueryString;
    const response = await withRouteScriptHint(usesRouteScript, async () =>
      await client.search(DEFAULT_INDEX_PATTERN, {
        size: 0,
        query: { bool: { filter: clauses } },
        aggs: { by_bucket: { terms: { ...bucketSource(opts), size }, aggs: { latency_percentiles: { percentiles: { field: "response_time_ms", percents: PERCENTS } } } } },
      }),
    );
    const rows = parseLatencyBuckets(response.aggregations);
    await emitRows({ command: "latency", format, save: opts.save, rows: rows as unknown as Record<string, unknown>[] });
  });
}

export function registerLatencyCommand(program: Command): void {
  const command = program
    .command("latency")
    .description(`RTR-only: p50/p95/p99 response_time_ms, bucketed by app or route, over a time window (${DEFAULT_INDEX_PATTERN})`)
    .option("--app <name>", "restrict to one CF app name")
    .option("--by <bucket>", 'bucket by "app" or "route" (the request path, query string removed)', parseByOption, "app")
    .option("--with-query-string", "with --by route: bucket each distinct full request (path and query string) separately", false)
    .option("--limit <n>", "maximum buckets to return, 0 for no limit", parseNonNegativeIntOption, DEFAULT_LATENCY_LIMIT);
  withTimeRangeOptions(command);
  withFormatOption(command);
  withSaveOption(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    await runLatency(command.opts<LatencyOpts>());
  });
}
