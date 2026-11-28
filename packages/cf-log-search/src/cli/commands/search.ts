import type { Command } from "commander";

import { DEFAULT_INDEX_PATTERN, DEFAULT_SEARCH_LIMIT, MAX_ROWS_FETCHED, SEARCH_PAGE_SIZE } from "../../config.js";
import { CfLogSearchError } from "../../errors.js";
import { fetchNewestHits } from "../../pit-pagination.js";
import { buildSearchQuery } from "../../query-builder.js";
import { LOG_ROW_SOURCE_FIELDS, mapHitToLogRow } from "../../row-mapper.js";
import type { RawLogSource } from "../../types.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { SearchOpts } from "../commandTypes.js";
import { toLogSearchFilters, withLogFilterOptions } from "../log-filter-options.js";
import { emitRows, parseFormat, parsePositiveIntOption, printNotice } from "../output.js";
import { withCredentialOptions, withFormatOption, withSaveOption, withTargetOptions, withTimeRangeOptions } from "../shared-options.js";

/** Above the ceiling a limit used to be cut down silently; saying so up front is clearer than a partial result. */
function parseLimitOption(value: string): number {
  const parsed = parsePositiveIntOption(value);
  if (parsed > MAX_ROWS_FETCHED) {
    throw new CfLogSearchError(
      "CONFIG",
      `--limit ${String(parsed)} is above search's ceiling of ${String(MAX_ROWS_FETCHED)} rows — narrow --since/--until or add filters (count shows how many rows match)`,
    );
  }
  return parsed;
}

function truncationNotice(shown: number, total: number, limit: number): string {
  const reach = limit < MAX_ROWS_FETCHED ? `raise --limit (up to ${String(MAX_ROWS_FETCHED)}), or narrow --since/--until or add filters` : "narrow --since/--until or add filters";
  return `showing ${String(shown)} of ${String(total)} matching rows — ${reach}, to see the rest.`;
}

async function runSearch(opts: SearchOpts): Promise<void> {
  const format = parseFormat(opts.format);
  const query = buildSearchQuery(toLogSearchFilters(opts));
  await withOpenSearchClient(opts, async (client) => {
    const page = await fetchNewestHits<RawLogSource>(client, DEFAULT_INDEX_PATTERN, query, {
      pageSize: SEARCH_PAGE_SIZE,
      maxTotal: opts.limit,
      sourceIncludes: LOG_ROW_SOURCE_FIELDS,
    });
    if (page.truncated) {
      printNotice(truncationNotice(page.hits.length, page.totalHits, opts.limit));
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
  command.option("--limit <n>", `maximum rows to fetch, newest first (at most ${String(MAX_ROWS_FETCHED)})`, parseLimitOption, DEFAULT_SEARCH_LIMIT);
  withTimeRangeOptions(command);
  withFormatOption(command);
  withSaveOption(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    await runSearch(command.opts<SearchOpts>());
  });
}
