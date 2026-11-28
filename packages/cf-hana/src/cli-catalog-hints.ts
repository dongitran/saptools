import type { ColumnListing, SynonymTarget } from "./catalog.js";
import {
  loadSuggestionCatalogObjects,
  rethrowWithPrivilegeHint,
  siblingBindingForSchema,
  siblingBindingRetry,
} from "./cli-query-hints.js";
import type { HanaClient } from "./client.js";
import { CLI_NAME } from "./config.js";
import type { CatalogObjectInfo } from "./metadata-cache.js";
import { formatSuggestions, rankCatalogSuggestions } from "./suggestion-ranking.js";
import { isInvalidCatalogObjectError } from "./suggestions.js";

function looseSchemaName(name: string): string {
  return name.trim().toUpperCase();
}

/** Why `requested` names no schema while `actual` exists: the case, spaces around a name, or both. */
function schemaMismatch(requested: string, actual: string): string {
  const spaces = requested.trim() !== requested || actual.trim() !== actual;
  const caseDiffers = requested.trim() !== actual.trim();
  if (spaces && caseDiffers) {
    return "schema names are case-sensitive and spaces count";
  }
  return spaces ? "spaces count in schema names" : "schema names are case-sensitive";
}

/**
 * Catalog names are compared exactly (HANA upper-cases only unquoted SQL
 * identifiers, and a quoted one keeps any spaces), so a lower-case or padded
 * schema argument silently lists nothing; catalog views also hide objects the
 * database user may not access, hence "visible". These notes go to stderr and
 * never change stdout or the exit code; any metadata failure just leaves the
 * extra hint out.
 */
async function schemaCaseHint(client: HanaClient, schema: string): Promise<string> {
  try {
    const others = (await client.listSchemas()).filter((name) => name !== schema);
    const match =
      others.find((name) => name.trim() === schema.trim()) ??
      others.find((name) => looseSchemaName(name) === looseSchemaName(schema));
    return match === undefined ? "" : `; ${schemaMismatch(schema, match)} - did you mean "${match}"?`;
  } catch {
    return "";
  }
}

/**
 * The line after the "nothing visible" note. HDI's design-time user deploys a
 * container but holds no read grants on the objects in it, so with `--role hdi`
 * the binding's own schema lists empty, and only that is said: another binding
 * would not change it. Otherwise a binding of this app that uses the schema is
 * named, since its database user is normally the one that can see the objects.
 */
function bindingNote(client: HanaClient, schema: string): string {
  const { info } = client;
  if (info.role === "hdi" && schema === info.schema) {
    return (
      `\n${CLI_NAME}: --role hdi connects as the HDI design-time user, which usually cannot see the ` +
      `objects in schema ${schema}; leave out --role hdi to list them as the runtime user`
    );
  }
  const owner = siblingBindingForSchema(info, schema);
  return owner === undefined ? "" : `\n${CLI_NAME}: ${siblingBindingRetry(owner, schema)}`;
}

/** Best-effort stderr note for an empty `tables` listing. */
export async function printEmptyTablesHint(client: HanaClient, schema: string): Promise<void> {
  const caseHint = await schemaCaseHint(client, schema);
  process.stderr.write(
    `${CLI_NAME}: no tables visible in schema "${schema}"${caseHint}${bindingNote(client, schema)}\n`,
  );
}

/** Best-effort stderr note for an empty `columns` listing, naming nearby tables, views and synonyms. */
export async function printEmptyColumnsHint(
  client: HanaClient,
  schema: string,
  table: string,
): Promise<void> {
  const note = `${CLI_NAME}: no table, view or synonym "${table}" visible in schema "${schema}"`;
  const extra = bindingNote(client, schema);
  let objects: readonly CatalogObjectInfo[];
  try {
    objects = await client.listCatalogObjects(schema);
  } catch {
    process.stderr.write(`${note}${extra}\n`);
    return;
  }
  if (objects.length === 0) {
    process.stderr.write(`${note}${await schemaCaseHint(client, schema)}${extra}\n`);
    return;
  }
  const suggestions = formatSuggestions(rankCatalogSuggestions({ schema, name: table }, objects));
  process.stderr.write(
    suggestions === undefined ? `${note}${extra}\n` : `${note}${extra}\n${suggestions}\n`,
  );
}

function objectLabel(target: SynonymTarget): string {
  const name = `${target.schema}.${target.name}`;
  return target.type === "" ? name : `${name} (${target.type})`;
}

/**
 * The columns a synonym lists are the ones of the object it stands for, so the
 * note names that object; when it shows none, the binding that uses its schema
 * is named, as for an empty listing.
 */
function synonymNote(
  client: HanaClient,
  schema: string,
  table: string,
  target: SynonymTarget,
  hasColumns: boolean,
): string {
  const subject = `${CLI_NAME}: "${table}" in schema "${schema}" is a synonym`;
  if (hasColumns) {
    return `${subject}; listing the columns of ${objectLabel(target)}`;
  }
  const hidden = `${subject} for ${objectLabel(target)}, but none of its columns are visible`;
  return `${hidden}${bindingNote(client, target.schema)}`;
}

/**
 * Best-effort stderr note after a `columns` listing: the object a synonym
 * stands for, or, when nothing was listed, the hint of {@link printEmptyColumnsHint}.
 */
export async function printColumnsListingHint(
  client: HanaClient,
  schema: string,
  table: string,
  listing: ColumnListing,
): Promise<void> {
  if (listing.synonymFor !== undefined) {
    const note = synonymNote(client, schema, table, listing.synonymFor, listing.columns.length > 0);
    process.stderr.write(`${note}\n`);
    return;
  }
  if (listing.columns.length === 0) {
    await printEmptyColumnsHint(client, schema, table);
  }
}

async function printCountSuggestions(
  client: HanaClient,
  schema: string,
  table: string,
  refresh: boolean,
): Promise<void> {
  let objects: readonly CatalogObjectInfo[];
  try {
    objects = await loadSuggestionCatalogObjects(client, schema, refresh);
  } catch {
    return;
  }
  if (objects.length === 0) {
    const caseHint = await schemaCaseHint(client, schema);
    process.stderr.write(
      `${CLI_NAME}: no tables, views or synonyms visible in schema "${schema}"` +
        `${caseHint}${bindingNote(client, schema)}\n`,
    );
    return;
  }
  const suggestions = formatSuggestions(rankCatalogSuggestions({ schema, name: table }, objects));
  if (suggestions !== undefined) {
    process.stderr.write(`${suggestions}\n`);
  }
}

/**
 * The error path of `count`, which names its table itself: when HANA cannot
 * find it, the close names in that schema (as for `query`), or what is wrong
 * with the schema when it shows nothing; for a missing privilege, the binding
 * advice. The error is then rethrown unchanged.
 */
export async function enrichAndRethrowCountError(
  error: unknown,
  client: HanaClient,
  schema: string,
  table: string,
  refresh: boolean,
): Promise<never> {
  if (isInvalidCatalogObjectError(error)) {
    await printCountSuggestions(client, schema, table, refresh);
  }
  return rethrowWithPrivilegeHint(error, client, schema);
}
