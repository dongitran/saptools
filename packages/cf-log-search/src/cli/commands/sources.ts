import type { Command } from "commander";

import { requireBuckets } from "../../aggregations.js";
import { DEFAULT_INDEX_PATTERN } from "../../config.js";
import { resolveTimeRange } from "../../query-builder.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { AppsOpts } from "../commandTypes.js";
import { emitRows, MAX_BUCKETS, parseBucketLimitOption, parseFormat } from "../output.js";
import { withCredentialOptions, withFormatOption, withSaveOption, withTargetOptions, withTimeRangeOptions } from "../shared-options.js";

const DEFAULT_SOURCES_LIMIT = 50;

async function runSources(opts: AppsOpts): Promise<void> {
  const format = parseFormat(opts.format);
  const query = { bool: { filter: [{ range: { "@timestamp": resolveTimeRange(opts.since, opts.until) } }] } };
  await withOpenSearchClient(opts, async (client) => {
    const size = opts.limit === 0 ? MAX_BUCKETS : opts.limit;
    const response = await client.search(DEFAULT_INDEX_PATTERN, {
      size: 0,
      query,
      aggs: { by_source: { terms: { field: "source_type.keyword", size } } },
    });
    const buckets = requireBuckets(response, "by_source");
    const rows = buckets.map((bucket) => ({ SOURCE_TYPE: bucket.key, DOC_COUNT: bucket.docCount }));
    await emitRows({ command: "sources", format, save: opts.save, rows });
  });
}

export function registerSourcesCommand(program: Command): void {
  const command = program
    .command("sources")
    .description(`which source_type values (RTR, APP/PROC/WEB, APP/TASK/*, and platform rows such as CELL, CELL/SSHD, SSH, PROXY, STG, API) are present in ${DEFAULT_INDEX_PATTERN} over a time window`)
    .option("--limit <n>", `maximum source types to return, 0 for up to ${String(MAX_BUCKETS)}`, parseBucketLimitOption, DEFAULT_SOURCES_LIMIT);
  withTimeRangeOptions(command);
  withFormatOption(command);
  withSaveOption(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    await runSources(command.opts<AppsOpts>());
  });
}
