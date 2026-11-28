import type { Command } from "commander";

import { CURATED_FIELDS } from "../../curated-fields.js";
import { CfLogSearchError } from "../../errors.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { FieldsOpts } from "../commandTypes.js";
import { emitRows, parseFormat, printNotice } from "../output.js";
import { withCredentialOptions, withFormatOption, withSaveOption, withTargetOptions } from "../shared-options.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flattenProperties(properties: Record<string, unknown>, prefix: string, rows: { field: string; type: string }[]): void {
  for (const [name, definition] of Object.entries(properties)) {
    if (!isRecord(definition)) {
      continue;
    }
    const path = prefix.length > 0 ? `${prefix}.${name}` : name;
    const type = definition["type"];
    if (typeof type === "string") {
      rows.push({ field: path, type });
    }
    const nestedProperties = definition["properties"];
    if (isRecord(nestedProperties)) {
      flattenProperties(nestedProperties, path, rows);
    }
    const multiFields = definition["fields"];
    if (isRecord(multiFields)) {
      for (const [subName, subDefinition] of Object.entries(multiFields)) {
        if (isRecord(subDefinition) && typeof subDefinition["type"] === "string") {
          rows.push({ field: `${path}.${subName}`, type: subDefinition["type"] });
        }
      }
    }
  }
}

const LISTED_INDEX_NAMES = 5;

/**
 * The mapping response is keyed by concrete index name, so an alias answers
 * under the index it stands for, and one standing for several answers under
 * each of them — reading only the requested name found nothing in either case
 * and printed an empty list.
 */
function singleIndexMapping(mappingResponse: unknown, requested: string): unknown {
  const indices = isRecord(mappingResponse) ? Object.keys(mappingResponse) : [];
  const [only] = indices;
  if (!isRecord(mappingResponse) || only === undefined) {
    throw new CfLogSearchError("OPENSEARCH_REQUEST_FAILED", `OpenSearch returned no mapping for ${requested}`);
  }
  if (indices.length > 1) {
    const listed = indices.slice(0, LISTED_INDEX_NAMES).join(", ");
    const more = indices.length > LISTED_INDEX_NAMES ? ", …" : "";
    throw new CfLogSearchError("CONFIG", `--index ${requested} names ${String(indices.length)} indices (${listed}${more}) — pass one of them`);
  }
  if (only !== requested) {
    printNotice(`${requested} is an alias of ${only}; listing ${only}'s mapping`);
  }
  return mappingResponse[only];
}

function flattenSingleIndexMapping(indexBlock: unknown): readonly { field: string; type: string }[] {
  const properties = isRecord(indexBlock) && isRecord(indexBlock["mappings"]) ? indexBlock["mappings"]["properties"] : undefined;
  const rows: { field: string; type: string }[] = [];
  if (isRecord(properties)) {
    flattenProperties(properties, "", rows);
  }
  return rows;
}

function requireOneIndex(index: string | undefined): string {
  if (index === undefined) {
    throw new CfLogSearchError(
      "CONFIG",
      "--raw requires --index <one-concrete-index-name> (e.g. logs-cfsyslog-000053) — a wildcard mapping fetch on this index family returns an enormous response merging every backing-index generation",
    );
  }
  if (index.includes("*") || index.includes(",")) {
    throw new CfLogSearchError("CONFIG", `--index "${index}" must name one concrete index, not a wildcard pattern or a list`);
  }
  return index;
}

async function runRawFields(opts: FieldsOpts): Promise<void> {
  const index = requireOneIndex(opts.index);
  const format = parseFormat(opts.format);
  await withOpenSearchClient(opts, async (client) => {
    const indexBlock = singleIndexMapping(await client.getMapping(index), index);
    const rows = flattenSingleIndexMapping(indexBlock).map((row) => ({ FIELD: row.field, TYPE: row.type }));
    await emitRows({ command: "fields --raw", format, save: opts.save, rows });
  });
}

async function runCuratedFields(opts: FieldsOpts): Promise<void> {
  const format = parseFormat(opts.format);
  const rows = CURATED_FIELDS.map((field) => ({ FIELD: field.field, TYPE: field.type, APPLIES_TO: field.appliesTo, NOTES: field.notes }));
  await emitRows({ command: "fields", format, save: opts.save, rows });
}

export function registerFieldsCommand(program: Command): void {
  const command = program
    .command("fields")
    .description("list queryable log fields — defaults to a curated, hand-verified reference (no network call); --raw fetches the real mapping for one concrete index")
    .option("--raw", "fetch the real OpenSearch mapping of --index instead of the curated reference", false)
    .option("--index <name>", "one concrete backing index whose real mapping to list, e.g. logs-cfsyslog-000053 (never a wildcard pattern or a list); implies --raw");
  withFormatOption(command);
  withSaveOption(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async () => {
    const opts = command.opts<FieldsOpts>();
    await (opts.raw || opts.index !== undefined ? runRawFields(opts) : runCuratedFields(opts));
  });
}
