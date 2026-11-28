import type { Command } from "commander";

import { DEFAULT_INDEX_PATTERN, DEFAULT_SEARCH_LIMIT, MAX_ROWS_FETCHED, SEARCH_PAGE_SIZE } from "../../config.js";
import { fetchNewestHits } from "../../pit-pagination.js";
import { buildSearchQuery } from "../../query-builder.js";
import { LOG_ROW_SOURCE_FIELDS, mapHitToLogRow } from "../../row-mapper.js";
import type { RawLogSource } from "../../types.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { SearchOpts } from "../commandTypes.js";
import { toLogSearchFilters, withLogFilterOptions } from "../log-filter-options.js";
import { checkUpperLimit, emitRows, parseFormat, printNotice } from "../output.js";
import { withCredentialOptions, withFormatOption, withSaveOption, withTargetOptions, withTimeRangeOptions } from "../shared-options.js";

function parseLimitOption(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--limit "${value}" must be a positive integer`);
  }
  return parsed;
}

async function runSearch(opts: SearchOpts): Promise<void> {
  const format = parseFormat(opts.format);
  checkUpperLimit(opts.limit);
  await withOpenSearchClient(opts, async (client) => {
    const query = buildSearchQuery(toLogSearchFilters(opts));
    const maxTotal = Math.min(opts.limit, MAX_ROWS_FETCHED);
    const page = await fetchNewestHits<RawLogSource>(client, DEFAULT_INDEX_PATTERN, query, {
      pageSize: SEARCH_PAGE_SIZE,
      maxTotal,
      sourceIncludes: LOG_ROW_SOURCE_FIELDS,
    });
    if (page.truncated) {
      printNotice(`showing ${String(page.hits.length)} of ${String(page.totalHits)} matching rows — narrow --since/--until or add filters, or raise --limit (capped at ${String(MAX_ROWS_FETCHED)}), to see more.`);
    }
    const rows = page.hits.map((hit) => mapHitToLogRow({ id: hit.id, source: hit.source }) as unknown as Record<string, unknown>);
    await emitRows({ command: "search", format, save: opts.save, rows });
  });
}

export function registerSearchCommand(program: Command): void {
  const command = program
    .command("search")
    .description(`full-text and structured search over historical SAP Cloud Foundry application logs (${DEFAULT_INDEX_PATTERN})`);
  withLogFilterOptions(command);
  command.option("--limit <n>", "maximum rows to fetch", parseLimitOption, DEFAULT_SEARCH_LIMIT);
  withTimeRangeOptions(command);
  withFormatOption(command);
  withSaveOption(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    await runSearch(command.opts<SearchOpts>());
  });
}
