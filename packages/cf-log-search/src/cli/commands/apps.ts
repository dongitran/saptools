import type { Command } from "commander";

import { requireBuckets } from "../../aggregations.js";
import { DEFAULT_INDEX_PATTERN } from "../../config.js";
import { resolveTimeRange } from "../../query-builder.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { AppsOpts } from "../commandTypes.js";
import { emitRows, MAX_BUCKETS, parseBucketLimitOption, parseFormat } from "../output.js";
import { withCredentialOptions, withFormatOption, withSaveOption, withTargetOptions, withTimeRangeOptions } from "../shared-options.js";

const DEFAULT_APPS_LIMIT = 50;

async function runApps(opts: AppsOpts): Promise<void> {
  const format = parseFormat(opts.format);
  const query = { bool: { filter: [{ range: { "@timestamp": resolveTimeRange(opts.since, opts.until) } }] } };
  await withOpenSearchClient(opts, async (client) => {
    const size = opts.limit === 0 ? MAX_BUCKETS : opts.limit;
    const response = await client.search(DEFAULT_INDEX_PATTERN, {
      size: 0,
      query,
      aggs: { by_app: { terms: { field: "app_name.keyword", size } } },
    });
    const buckets = requireBuckets(response, "by_app");
    const rows = buckets.map((bucket) => ({ APP: bucket.key, DOC_COUNT: bucket.docCount }));
    await emitRows({ command: "apps", format, save: opts.save, rows });
  });
}

export function registerAppsCommand(program: Command): void {
  const command = program
    .command("apps")
    .description(`which CF apps are logging in ${DEFAULT_INDEX_PATTERN}, and how much, over a time window`)
    .option("--limit <n>", `maximum apps to return, 0 for up to ${String(MAX_BUCKETS)}`, parseBucketLimitOption, DEFAULT_APPS_LIMIT);
  withTimeRangeOptions(command);
  withFormatOption(command);
  withSaveOption(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    await runApps(command.opts<AppsOpts>());
  });
}
