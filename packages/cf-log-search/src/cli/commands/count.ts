import type { Command } from "commander";

import type { AggregationAnswer } from "../../aggregations.js";
import { requireAggregation } from "../../aggregations.js";
import { DEFAULT_INDEX_PATTERN } from "../../config.js";
import { CfLogSearchError } from "../../errors.js";
import { buildSearchQuery } from "../../query-builder.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { CountDimension, CountOpts } from "../commandTypes.js";
import { toLogSearchFilters, withLogFilterOptions } from "../log-filter-options.js";
import { emitRows, MAX_BUCKETS, once, parseBucketLimitOption, parseFormat, print, printNotice } from "../output.js";
import { withCredentialOptions, withTargetOptions, withTimeRangeOptions } from "../shared-options.js";

const DEFAULT_BREAKDOWN_LIMIT = 20;
const NO_VALUE = "(none)";

const DIMENSIONS: readonly CountDimension[] = [
  { name: "app", field: "app_name.keyword", column: "APP" },
  { name: "space", field: "space_name.keyword", column: "SPACE" },
  { name: "level", field: "level.keyword", column: "LEVEL" },
  { name: "logger", field: "logger.keyword", column: "LOGGER" },
  { name: "source-type", field: "source_type.keyword", column: "SOURCE_TYPE" },
  { name: "status", field: "response_status", column: "STATUS" },
  { name: "method", field: "method.keyword", column: "METHOD" },
];

function parseByOption(value: string): CountDimension {
  const dimension = DIMENSIONS.find((candidate) => candidate.name === value);
  if (dimension === undefined) {
    throw new CfLogSearchError("CONFIG", `--by must be one of ${DIMENSIONS.map((candidate) => candidate.name).join(", ")} — got "${value}"`);
  }
  return dimension;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A numeric field such as `response_status` answers with number keys. */
function bucketKey(key: unknown): string | undefined {
  if (typeof key === "string") {
    return key;
  }
  return typeof key === "number" ? String(key) : undefined;
}

interface BreakdownRow {
  readonly value: string;
  readonly count: number;
}

/** Strict like the breakdown itself: without this count the rows would no longer add up to the plain count. */
function rowsWithoutValue(answer: AggregationAnswer): number {
  const withoutValue = answer.aggregations?.["without_value"];
  if (isRecord(withoutValue) && typeof withoutValue["doc_count"] === "number") {
    return withoutValue["doc_count"];
  }
  if (answer.totalShards === 0) {
    return 0;
  }
  throw new CfLogSearchError("OPENSEARCH_REQUEST_FAILED", `OpenSearch's answer has no "without_value" aggregation, so it cannot be read as a result`);
}

/** OpenSearch lists the values most rows first; "(none)" goes where its count puts it, after any value with the same count. */
function breakdownRows(answer: AggregationAnswer): { rows: BreakdownRow[]; otherRows: number } {
  const breakdown = requireAggregation(answer, "by_value");
  const rows: BreakdownRow[] = [];
  for (const bucket of breakdown.buckets) {
    const value = isRecord(bucket) ? bucketKey(bucket["key"]) : undefined;
    if (isRecord(bucket) && value !== undefined && typeof bucket["doc_count"] === "number") {
      rows.push({ value, count: bucket["doc_count"] });
    }
  }
  const missing = rowsWithoutValue(answer);
  if (missing > 0) {
    const position = rows.findIndex((row) => row.count < missing);
    rows.splice(position === -1 ? rows.length : position, 0, { value: NO_VALUE, count: missing });
  }
  return { rows, otherRows: breakdown.otherDocCount };
}

function otherRowsNotice(otherRows: number, dimension: CountDimension, size: number): string {
  const more = `${String(otherRows)} more matching rows have other ${dimension.name} values`;
  return size >= MAX_BUCKETS
    ? `${more}, past the ${String(MAX_BUCKETS)} one breakdown can list — narrow the filters or the window to see them`
    : `${more} — raise --limit to list them`;
}

/**
 * Rows without the field (router rows have no level, application rows no
 * status) are counted as "(none)", so the breakdown adds up to what a plain
 * count reports.
 */
async function runBreakdown(opts: CountOpts, dimension: CountDimension): Promise<void> {
  const format = parseFormat(opts.format);
  const query = buildSearchQuery(toLogSearchFilters(opts));
  const size = opts.limit === 0 ? MAX_BUCKETS : opts.limit;
  await withOpenSearchClient(opts, async (client) => {
    const response = await client.search(DEFAULT_INDEX_PATTERN, {
      size: 0,
      query,
      aggs: { by_value: { terms: { field: dimension.field, size } }, without_value: { missing: { field: dimension.field } } },
    });
    const { rows, otherRows } = breakdownRows(response);
    if (otherRows > 0) {
      printNotice(otherRowsNotice(otherRows, dimension, size));
    }
    const outputRows = rows.map((row) => ({ [dimension.column]: row.value, DOC_COUNT: row.count }));
    await emitRows({ command: "count --by", format, save: opts.save, rows: outputRows });
  });
}

async function runCount(opts: CountOpts, givenOptions: readonly string[]): Promise<void> {
  if (opts.by !== undefined) {
    await runBreakdown(opts, opts.by);
    return;
  }
  if (givenOptions.length > 0) {
    throw new CfLogSearchError("CONFIG", "--format, --save and --limit apply only to count --by; count alone prints one number");
  }
  const query = buildSearchQuery(toLogSearchFilters(opts));
  await withOpenSearchClient(opts, async (client) => {
    const total = await client.count(DEFAULT_INDEX_PATTERN, { query });
    print(String(total));
  });
}

export function registerCountCommand(program: Command): void {
  const command = program.command("count").description(`count matching rows in ${DEFAULT_INDEX_PATTERN} without fetching them, or break the count down by one field with --by`);
  withLogFilterOptions(command);
  command
    .option("--by <field>", `break the count down by ${DIMENSIONS.map((dimension) => dimension.name).join(", ")} — most rows first, rows without the field as ${NO_VALUE}`, once("--by", parseByOption))
    .option("--limit <n>", `with --by: how many values to list, 0 for up to ${String(MAX_BUCKETS)}`, parseBucketLimitOption, DEFAULT_BREAKDOWN_LIMIT);
  withTimeRangeOptions(command);
  command
    .option("--format <format>", "with --by: output format: table, json, json-compact, or csv", "table")
    .option("--save", "with --by: save the breakdown and print a ref instead of printing it", false);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    const givenOptions = ["format", "save", "limit"].filter((name) => command.getOptionValueSource(name) === "cli");
    await runCount(command.opts<CountOpts>(), givenOptions);
  });
}
