import { shellArgument } from "./cli-options.js";
import type { HanaClient } from "./client.js";
import { CLI_NAME } from "./config.js";
import { QueryError, databaseCode, errorMessage } from "./errors.js";
import { loadCatalogObjectsWithCache, toMetadataCacheScope } from "./metadata-cache.js";
import type { CatalogObjectInfo } from "./metadata-cache.js";
import { applyAutoLimit } from "./safety.js";
import {
  formatColumnSuggestions,
  formatSuggestions,
  rankCatalogSuggestions,
  rankNameSuggestions,
} from "./suggestion-ranking.js";
import {
  extractInvalidColumnReferenceFromError,
  extractMissingObjectName,
  extractMissingObjectNameFromError,
  extractReferencedObjectNames,
  isInvalidCatalogObjectError,
  tablesForColumn,
} from "./suggestions.js";
import type { MissingObjectName } from "./suggestions.js";
import type { ColumnInfo, HanaBindingSummary, HanaClientInfo, QueryResultColumn } from "./types.js";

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

/**
 * The tables, views and synonyms of `schema` for typo suggestions. The
 * binding's own schema is read through the 30-minute metadata cache, which
 * `refresh` bypasses; another schema is listed directly.
 */
export async function loadSuggestionCatalogObjects(
  client: HanaClient,
  schema: string,
  refresh: boolean,
): Promise<readonly CatalogObjectInfo[]> {
  if (schema !== client.info.schema) {
    return await client.listCatalogObjects(schema);
  }
  try {
    return await loadCatalogObjectsWithCache(
      toMetadataCacheScope(client.info),
      refresh,
      async () => await client.listCatalogObjects(schema),
    );
  } catch {
    // A direct retry keeps transient cache I/O from hiding useful suggestions.
    return await client.listCatalogObjects(schema);
  }
}

/**
 * The candidates for a name HANA could not find: the objects of the schema it
 * looked in, else the binding's own. HANA prints a schema it cannot find as
 * written (`app_schema` for `APP_SCHEMA`), and the ranking compares schema
 * names loosely, so the binding's own objects can still be the right ones.
 */
async function suggestionCandidates(
  client: HanaClient,
  requested: MissingObjectName,
  refresh: boolean,
): Promise<readonly CatalogObjectInfo[]> {
  const own = client.info.schema;
  const schema = requested.schema ?? own;
  const objects = await loadSuggestionCatalogObjects(client, schema, refresh);
  if (objects.length > 0 || schema === own) {
    return objects;
  }
  return await loadSuggestionCatalogObjects(client, own, refresh);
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

/** The binding of this app, other than the current one, whose schema is `schema`. */
export function siblingBindingForSchema(
  info: HanaClientInfo,
  schema: string,
): HanaBindingSummary | undefined {
  return otherBindings(info).find((binding) => binding.schema === schema);
}

/** `binding B on this app uses schema S; retry with --binding B`, the flag quoted for a shell. */
export function siblingBindingRetry(binding: HanaBindingSummary, schema: string): string {
  return (
    `binding ${bindingLabel(binding)} on this app uses schema ${schema}; ` +
    `retry with ${bindingFlag(binding)}`
  );
}

function otherBindingLines(info: HanaClientInfo, schema: string): readonly string[] {
  const owner = siblingBindingForSchema(info, schema);
  if (owner !== undefined) {
    return [`${CLI_NAME}: ${siblingBindingRetry(owner, schema)} (no automatic retry was attempted).`];
  }
  const others = otherBindings(info);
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

/**
 * The HDI design-time user deploys the container but usually holds no read
 * grant on the objects in it; another binding would not help with that, so
 * this note is the only advice given for the binding's own schema.
 */
function hdiOwnSchemaNote(info: HanaClientInfo, schema: string): string | undefined {
  if (info.role !== "hdi" || schema !== info.schema) {
    return undefined;
  }
  return (
    `${CLI_NAME}: --role hdi connects as the HDI design-time user, which usually cannot read the ` +
    `objects in schema ${schema}; leave out --role hdi to read them as the runtime user.`
  );
}

function printInsufficientPrivilegeHint(client: HanaClient, schema: string): void {
  const { info } = client;
  const binding = info.bindingName ??
    (info.bindingIndex === undefined ? "unknown" : `#${String(info.bindingIndex)}`);
  const header =
    `${CLI_NAME}: insufficient privilege for schema ${schema} as database user ` +
    `${client.databaseUser || "unknown"} (current binding: ${binding}).`;
  const hdiNote = hdiOwnSchemaNote(info, schema);
  const advice = hdiNote === undefined ? otherBindingLines(info, schema) : [hdiNote];
  process.stderr.write(`${[header, ...advice].join("\n")}\n`);
}

/**
 * HANA Cloud's 258 message names no object, so the schema is read from the
 * statement, where an unqualified name means the binding's own schema. That
 * schema is the one least likely to lack a grant, so the hint names the first
 * other schema that another binding of this app uses (retrying with it may
 * work), else the first other schema, else the binding's own.
 */
function privilegeHintSchema(info: HanaClientInfo, sql: string): string {
  const foreign = extractReferencedObjectNames(sql)
    .map((reference) => reference.schema ?? info.schema)
    .filter((schema) => schema !== info.schema);
  return (
    foreign.find((schema) => siblingBindingForSchema(info, schema) !== undefined) ??
    foreign[0] ??
    info.schema
  );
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

/** Each table costs a few catalog reads, more when synonyms are followed, so a failed statement waits on this many at most. */
const MAX_COLUMN_LOOKUP_TABLES = 4;
/** HANA resolves an unqualified name the connection's schema lacks through the public synonyms, in schema PUBLIC. */
const PUBLIC_SYNONYM_SCHEMA = "PUBLIC";

async function columnsOfTable(client: HanaClient, table: MissingObjectName): Promise<readonly ColumnInfo[]> {
  if (table.schema !== undefined) {
    return await client.listColumns(table.schema, table.name);
  }
  const columns = await client.listColumns(client.info.schema, table.name);
  return columns.length > 0 ? columns : await client.listColumns(PUBLIC_SYNONYM_SCHEMA, table.name);
}

/** The columns of the tables, one per name, read one table at a time; a table that cannot be read adds none. */
async function columnsOfTables(
  client: HanaClient,
  tables: readonly MissingObjectName[],
): Promise<readonly ColumnInfo[]> {
  const byName = new Map<string, ColumnInfo>();
  for (const table of tables) {
    try {
      for (const column of await columnsOfTable(client, table)) {
        if (!byName.has(column.name)) {
          byName.set(column.name, column);
        }
      }
    } catch {
      // The other tables' columns still make useful suggestions.
    }
  }
  return [...byName.values()];
}

/**
 * HANA error 260 names the column, not its table, so the candidates are the
 * columns of the table its qualifier names, else of every table the
 * statement reads.
 */
async function printColumnSuggestions(
  error: unknown,
  client: HanaClient,
  sql: string,
): Promise<void> {
  if (databaseCode(error) !== 260) {
    return;
  }
  const column = extractInvalidColumnReferenceFromError(error);
  if (column === undefined) {
    return;
  }
  const tables = tablesForColumn(sql, column.qualifier).slice(0, MAX_COLUMN_LOOKUP_TABLES);
  const columns = await columnsOfTables(client, tables);
  const text = formatColumnSuggestions(rankNameSuggestions(column.name, columns));
  if (text !== undefined) {
    process.stderr.write(`${text}\n`);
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
    const objects = await suggestionCandidates(client, requested, refresh);
    const text = formatSuggestions(rankCatalogSuggestions(requested, objects));
    if (text !== undefined) {
      process.stderr.write(`${text}\n`);
    }
  } catch {
    // Keep stderr focused on the original query failure without reliable metadata.
  }
}

const SQL_SYNTAX_ERROR = 257;
const SYNTAX_ERROR_AT_LIMIT = /\bnear\s+"?LIMIT\b/i;

/**
 * The automatic row cap appends `LIMIT <n+1>` to a SELECT without a top-level
 * row cap, so a statement that ends mid-clause (`... WHERE`) fails near a
 * LIMIT its author never wrote.
 */
function autoLimitSyntaxNote(
  error: unknown,
  sql: string,
  autoLimit: number | false | undefined,
): string | undefined {
  if (typeof autoLimit !== "number" || databaseCode(error) !== SQL_SYNTAX_ERROR) {
    return undefined;
  }
  if (!SYNTAX_ERROR_AT_LIMIT.test(errorMessage(error)) || !applyAutoLimit(sql, autoLimit).applied) {
    return undefined;
  }
  return (
    `${CLI_NAME}: the automatic row cap added LIMIT ${String(autoLimit + 1)} to this statement; ` +
    "the syntax error is most likely in your SQL just before that LIMIT. " +
    "Pass --no-auto-limit to send the statement unchanged."
  );
}

/**
 * Print the hints a failed statement calls for on stderr, then rethrow it.
 * `autoLimit` is the row cap the statement ran with (`false` when it is off);
 * without it, a syntax error at the cap's LIMIT gets no note.
 */
export async function enrichAndRethrowQueryError(
  error: unknown,
  client: HanaClient,
  sql: string,
  refresh: boolean,
  autoLimit?: number | false,
): Promise<never> {
  if (isInsufficientPrivilegeError(error)) {
    printInsufficientPrivilegeHint(client, privilegeHintSchema(client.info, sql));
    throw error;
  }
  if (isLobSortOrGroupError(error)) {
    printLobSortOrGroupHint();
    throw error;
  }
  const limitNote = autoLimitSyntaxNote(error, sql, autoLimit);
  if (limitNote !== undefined) {
    process.stderr.write(`${limitNote}\n`);
    throw error;
  }

  await printColumnSuggestions(error, client, sql);
  await printCatalogObjectSuggestions(error, client, sql, refresh);
  throw error;
}
