import type { HanaClient } from "./client.js";
import { CLI_NAME } from "./config.js";
import { formatSuggestions, rankCatalogSuggestions } from "./suggestions.js";

/**
 * Catalog names are compared exactly (HANA upper-cases only unquoted SQL
 * identifiers), so a lower-case schema or table argument silently lists
 * nothing; catalog views also hide objects the database user may not access,
 * hence "visible". These notes go to stderr and never change stdout or the
 * exit code; any metadata failure just leaves the extra hint out.
 */
async function schemaCaseHint(client: HanaClient, schema: string): Promise<string> {
  try {
    const wanted = schema.toUpperCase();
    const match = (await client.listSchemas()).find(
      (name) => name !== schema && name.toUpperCase() === wanted,
    );
    return match === undefined
      ? ""
      : `; schema names are case-sensitive - did you mean "${match}"?`;
  } catch {
    return "";
  }
}

/**
 * HDI's design-time user deploys a container but holds no read grants on the
 * objects in it, so with `--role hdi` the binding's own schema lists empty.
 */
function hdiRoleNote(client: HanaClient, schema: string): string {
  if (client.info.role !== "hdi" || schema !== client.info.schema) {
    return "";
  }
  return (
    `\n${CLI_NAME}: --role hdi connects as the HDI design-time user, which usually cannot see the ` +
    `objects in schema ${schema}; leave out --role hdi to list them as the runtime user`
  );
}

/** Best-effort stderr note for an empty `tables` listing. */
export async function printEmptyTablesHint(client: HanaClient, schema: string): Promise<void> {
  const caseHint = await schemaCaseHint(client, schema);
  process.stderr.write(
    `${CLI_NAME}: no tables visible in schema "${schema}"${caseHint}${hdiRoleNote(client, schema)}\n`,
  );
}

/** Best-effort stderr note for an empty `columns` listing, naming nearby tables and views. */
export async function printEmptyColumnsHint(
  client: HanaClient,
  schema: string,
  table: string,
): Promise<void> {
  const roleNote = hdiRoleNote(client, schema);
  const note = `${CLI_NAME}: no table or view "${table}" visible in schema "${schema}"${roleNote}`;
  let objects: Awaited<ReturnType<HanaClient["listCatalogObjects"]>>;
  try {
    objects = await client.listCatalogObjects(schema);
  } catch {
    process.stderr.write(`${note}\n`);
    return;
  }
  if (objects.length === 0) {
    process.stderr.write(`${note}${await schemaCaseHint(client, schema)}\n`);
    return;
  }
  const suggestions = formatSuggestions(rankCatalogSuggestions({ schema, name: table }, objects));
  process.stderr.write(suggestions === undefined ? `${note}\n` : `${note}\n${suggestions}\n`);
}
