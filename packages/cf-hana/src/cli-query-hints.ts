import { shellArgument } from "./cli-options.js";
import type { HanaClient } from "./client.js";
import { CLI_NAME } from "./config.js";
import { QueryError, databaseCode, errorMessage } from "./errors.js";
import { loadCatalogObjectsWithCache, toMetadataCacheScope } from "./metadata-cache.js";
import {
  extractInvalidColumnNameFromError,
  extractMissingObjectName,
  extractMissingObjectNameFromError,
  formatColumnSuggestions,
  formatSuggestions,
  isInvalidCatalogObjectError,
  rankCatalogSuggestions,
  rankNameSuggestions,
} from "./suggestions.js";
import type { HanaBindingSummary, HanaClientInfo, QueryResultColumn } from "./types.js";

/**
 * The note for a result whose same-named columns (`A.ID, B.ID`) were given
 * distinct keys, so a reader does not mistake ID_2 for a real column name.
 */
export function renamedColumnsNote(columns: readonly QueryResultColumn[]): string | undefined {
  const renames = columns.flatMap((column) =>
    column.sourceName === undefined ? [] : [`${column.sourceName} -> ${column.name}`],
  );
  if (renames.length === 0) {
    return undefined;
  }
  return (
    `${CLI_NAME}: columns with the same name were renamed so no value is lost: ` +
    `${renames.join(", ")}. Use AS aliases to choose the names.`
  );
}

async function loadSuggestionCatalogObjects(
  client: HanaClient,
  refresh: boolean,
): Promise<Awaited<ReturnType<HanaClient["listCatalogObjects"]>>> {
  try {
    return await loadCatalogObjectsWithCache(
      toMetadataCacheScope(client.info),
      refresh,
      async () => await client.listCatalogObjects(client.info.schema),
    );
  } catch {
    // A direct retry keeps transient cache I/O from hiding useful suggestions.
    return await client.listCatalogObjects(client.info.schema);
  }
}

// 266/274 carry the older "LOB type is not allowed in ORDER BY clause" wording;
// HANA Cloud raises 264 `invalid datatype: "C" LOB type in ORDER BY clause`
// (also GROUP BY and "distinct select").
const LOB_SORT_OR_GROUP_CODES = new Set([264, 266, 274]);
const LOB_SORT_OR_GROUP_PATTERN =
  /LOB type (?:is not allowed )?in (?:ORDER BY|GROUP BY|distinct select) clause/i;

function isLobSortOrGroupError(error: unknown): boolean {
  const code = databaseCode(error);
  if (code === undefined || !LOB_SORT_OR_GROUP_CODES.has(code)) {
    return false;
  }
  return error instanceof QueryError && LOB_SORT_OR_GROUP_PATTERN.test(error.message);
}

function printLobSortOrGroupHint(): void {
  const lines = [
    `${CLI_NAME}: HANA cannot ORDER BY or GROUP BY NCLOB/CLOB/BLOB columns directly, or use them in SELECT DISTINCT.`,
    `${CLI_NAME}: Remove the LOB column from ORDER BY/GROUP BY/DISTINCT or wrap it as TO_VARCHAR(<column>).`,
  ];
  process.stderr.write(`${lines.join("\n")}\n`);
}

function isInsufficientPrivilegeError(error: unknown): boolean {
  return databaseCode(error) === 258 || /\binsufficient privilege\b/i.test(errorMessage(error));
}

function bindingLabel(binding: HanaBindingSummary): string {
  return binding.name ?? `#${String(binding.index)}`;
}

function bindingFlag(binding: HanaBindingSummary): string {
  return binding.name === undefined
    ? `--binding-index ${String(binding.index)}`
    : `--binding ${shellArgument(binding.name)}`;
}

/**
 * The other bindings of the app. Clients built before binding schemas were
 * recorded only know the names, so those fall back to name-only summaries.
 */
function otherBindings(info: HanaClientInfo): readonly HanaBindingSummary[] {
  const isCurrent = (binding: HanaBindingSummary): boolean =>
    binding.index === info.bindingIndex ||
    (binding.name !== undefined && binding.name === info.bindingName);
  if (info.availableBindings !== undefined) {
    return info.availableBindings.filter((binding) => !isCurrent(binding));
  }
  return (info.availableBindingNames ?? [])
    .filter((name) => name !== info.bindingName)
    .map((name, index) => ({ index, name, schema: "" }));
}

function otherBindingLines(info: HanaClientInfo, schema: string): readonly string[] {
  const others = otherBindings(info);
  const owner = others.find((binding) => binding.schema === schema);
  if (owner !== undefined) {
    return [
      `${CLI_NAME}: binding ${bindingLabel(owner)} on this app uses schema ${schema}; ` +
        `retry with ${bindingFlag(owner)} (no automatic retry was attempted).`,
    ];
  }
  const lines: string[] = [];
  if (others.length > 0) {
    const listed = others.map((binding) =>
      binding.schema === "" ? bindingLabel(binding) : `${bindingLabel(binding)} (schema ${binding.schema})`,
    );
    lines.push(
      `${CLI_NAME}: other HANA bindings on this app: ${listed.join(", ")}; none uses schema ${schema}.`,
    );
  }
  lines.push(
    `${CLI_NAME}: try another app or full selector whose binding has the grant; ` +
      "no automatic retry was attempted.",
  );
  return lines;
}

function printInsufficientPrivilegeHint(client: HanaClient, schema: string): void {
  const { info } = client;
  const binding = info.bindingName ??
    (info.bindingIndex === undefined ? "unknown" : `#${String(info.bindingIndex)}`);
  const lines = [
    `${CLI_NAME}: insufficient privilege for schema ${schema} as database user ` +
      `${client.databaseUser || "unknown"} (current binding: ${binding}).`,
  ];
  if (info.role === "hdi" && schema === info.schema) {
    lines.push(
      `${CLI_NAME}: --role hdi connects as the HDI design-time user, which usually cannot read the ` +
        `objects in schema ${schema}; leave out --role hdi to read them as the runtime user.`,
    );
  }
  lines.push(...otherBindingLines(info, schema));
  process.stderr.write(`${lines.join("\n")}\n`);
}

export function rethrowWithPrivilegeHint(
  error: unknown,
  client: HanaClient,
  schema: string,
): never {
  if (isInsufficientPrivilegeError(error)) {
    printInsufficientPrivilegeHint(client, schema);
  }
  throw error;
}

async function printColumnSuggestions(
  error: unknown,
  client: HanaClient,
  sql: string,
): Promise<void> {
  if (databaseCode(error) !== 260) {
    return;
  }
  const columnName = extractInvalidColumnNameFromError(error);
  const tableName = extractMissingObjectName(sql);
  if (columnName === undefined || tableName === undefined) {
    return;
  }

  try {
    const columns = await client.listColumns(
      tableName.schema ?? client.info.schema,
      tableName.name,
    );
    const text = formatColumnSuggestions(rankNameSuggestions(columnName, columns));
    if (text !== undefined) {
      process.stderr.write(`${text}\n`);
    }
  } catch {
    // Keep stderr focused on the original query failure without reliable metadata.
  }
}

async function printCatalogObjectSuggestions(
  error: unknown,
  client: HanaClient,
  sql: string,
  refresh: boolean,
): Promise<void> {
  if (!isInvalidCatalogObjectError(error)) {
    return;
  }
  const requested = extractMissingObjectNameFromError(error) ?? extractMissingObjectName(sql);
  if (requested === undefined) {
    return;
  }
  try {
    const objects = await loadSuggestionCatalogObjects(client, refresh);
    const text = formatSuggestions(rankCatalogSuggestions(requested, objects));
    if (text !== undefined) {
      process.stderr.write(`${text}\n`);
    }
  } catch {
    // Keep stderr focused on the original query failure without reliable metadata.
  }
}

export async function enrichAndRethrowQueryError(
  error: unknown,
  client: HanaClient,
  sql: string,
  refresh: boolean,
): Promise<never> {
  if (isInsufficientPrivilegeError(error)) {
    const schema = extractMissingObjectName(sql)?.schema ?? client.info.schema;
    printInsufficientPrivilegeHint(client, schema);
    throw error;
  }
  if (isLobSortOrGroupError(error)) {
    printLobSortOrGroupHint();
    throw error;
  }

  await printColumnSuggestions(error, client, sql);
  await printCatalogObjectSuggestions(error, client, sql, refresh);
  throw error;
}
