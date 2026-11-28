import type { Command } from "commander";

import { DEFAULT_INDEX_PATTERN } from "../../config.js";
import { buildSearchQuery } from "../../query-builder.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { CountOpts } from "../commandTypes.js";
import { toLogSearchFilters, withLogFilterOptions } from "../log-filter-options.js";
import { print } from "../output.js";
import { withCredentialOptions, withTargetOptions, withTimeRangeOptions } from "../shared-options.js";

async function runCount(opts: CountOpts): Promise<void> {
  await withOpenSearchClient(opts, async (client) => {
    const query = buildSearchQuery(toLogSearchFilters(opts));
    const total = await client.count(DEFAULT_INDEX_PATTERN, { query });
    print(String(total));
  });
}

export function registerCountCommand(program: Command): void {
  const command = program.command("count").description(`count matching rows in ${DEFAULT_INDEX_PATTERN} without fetching them`);
  withLogFilterOptions(command);
  withTimeRangeOptions(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    await runCount(command.opts<CountOpts>());
  });
}
