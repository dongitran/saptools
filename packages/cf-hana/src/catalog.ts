import type { Connection } from "./connection.js";
import { isCatalogObjectType } from "./metadata-cache.js";
import type { CatalogObjectInfo } from "./metadata-cache.js";
import type { ColumnInfo, QueryRow, TableInfo } from "./types.js";

interface SchemaRow {
  readonly SCHEMA_NAME: string;
}

interface TableRow {
  readonly SCHEMA_NAME: string;
  readonly TABLE_NAME: string;
  readonly TABLE_TYPE: string;
}

interface CatalogObjectRow {
  readonly SCHEMA_NAME: string;
  readonly OBJECT_NAME: string;
  readonly OBJECT_TYPE: string;
}

interface ColumnRow {
  readonly COLUMN_NAME: string;
  readonly DATA_TYPE_NAME: string;
  readonly LENGTH: number | null;
  readonly SCALE: number | null;
  readonly IS_NULLABLE: string;
  readonly POSITION: number;
}

export interface TableDescription {
  readonly table: TableInfo | undefined;
  readonly columns: readonly ColumnInfo[];
}

/** The object a synonym stands for, as `SYS.SYNONYMS` names it. */
export interface SynonymTarget {
  readonly schema: string;
  readonly name: string;
  /** `OBJECT_TYPE` as HANA reports it (`TABLE`, `VIEW`, `SYNONYM`, ...); empty when it reports none. */
  readonly type: string;
}

export interface ColumnListing {
  readonly columns: readonly ColumnInfo[];
  /** Set when the name is a synonym: the object it stands for, whose columns `columns` are. */
  readonly synonymFor?: SynonymTarget;
}

/** Synonyms may name other synonyms; this many lookups end the chain (and any cycle). */
const MAX_SYNONYM_HOPS = 4;

/** List every schema visible to the current user. */
export async function listSchemas(connection: Connection): Promise<readonly string[]> {
  const result = await connection.query<SchemaRow>(
    "SELECT SCHEMA_NAME FROM SYS.SCHEMAS ORDER BY SCHEMA_NAME",
    [],
    { autoLimit: false },
  );
  return result.rows.map((row) => row.SCHEMA_NAME);
}

/** List the tables in a schema. */
export async function listTables(
  connection: Connection,
  schema: string,
): Promise<readonly TableInfo[]> {
  const result = await connection.query<TableRow>(
    "SELECT SCHEMA_NAME, TABLE_NAME, TABLE_TYPE FROM SYS.TABLES " +
      "WHERE SCHEMA_NAME = ? ORDER BY TABLE_NAME",
    [schema],
    { autoLimit: false },
  );
  return result.rows.map((row) => ({
    schema: row.SCHEMA_NAME,
    name: row.TABLE_NAME,
    type: row.TABLE_TYPE,
    rowCount: undefined,
  }));
}

/**
 * List the table, view and synonym names in a schema for typo recovery
 * suggestions. The type literals are cast to one length so no branch of the
 * union can shorten another's.
 */
export async function listCatalogObjects(
  connection: Connection,
  schema: string,
): Promise<readonly CatalogObjectInfo[]> {
  const result = await connection.query<CatalogObjectRow>(
    "SELECT SCHEMA_NAME, TABLE_NAME AS OBJECT_NAME, CAST('TABLE' AS VARCHAR(7)) AS OBJECT_TYPE " +
      "FROM SYS.TABLES WHERE SCHEMA_NAME = ? UNION ALL " +
      "SELECT SCHEMA_NAME, VIEW_NAME AS OBJECT_NAME, CAST('VIEW' AS VARCHAR(7)) AS OBJECT_TYPE " +
      "FROM SYS.VIEWS WHERE SCHEMA_NAME = ? UNION ALL " +
      "SELECT SCHEMA_NAME, SYNONYM_NAME AS OBJECT_NAME, CAST('SYNONYM' AS VARCHAR(7)) AS OBJECT_TYPE " +
      "FROM SYS.SYNONYMS WHERE SCHEMA_NAME = ? ORDER BY OBJECT_NAME",
    [schema, schema, schema],
    { autoLimit: false },
  );
  return result.rows.flatMap((row) => {
    const type = row.OBJECT_TYPE;
    return isCatalogObjectType(type) ? [{ schema: row.SCHEMA_NAME, name: row.OBJECT_NAME, type }] : [];
  });
}

/**
 * The columns of a table or view, ordered by position. HANA describes a
 * view's columns only in `SYS.VIEW_COLUMNS`; a table and a view cannot share a
 * name inside one schema, so the union never returns both.
 */
async function readColumns(
  connection: Connection,
  schema: string,
  table: string,
): Promise<readonly ColumnInfo[]> {
  const result = await connection.query<ColumnRow>(
    "SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, SCALE, IS_NULLABLE, POSITION " +
      "FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = ? AND TABLE_NAME = ? UNION ALL " +
      "SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, SCALE, IS_NULLABLE, POSITION " +
      "FROM SYS.VIEW_COLUMNS WHERE SCHEMA_NAME = ? AND VIEW_NAME = ? ORDER BY POSITION",
    [schema, table, schema, table],
    { autoLimit: false },
  );
  return result.rows.map((row) => ({
    name: row.COLUMN_NAME,
    dataType: row.DATA_TYPE_NAME,
    length: row.LENGTH ?? undefined,
    scale: row.SCALE ?? undefined,
    nullable: row.IS_NULLABLE === "TRUE",
    position: row.POSITION,
  }));
}

function toSynonymTarget(row: QueryRow | undefined): SynonymTarget | undefined {
  const schema = row?.["OBJECT_SCHEMA"];
  const name = row?.["OBJECT_NAME"];
  const type = row?.["OBJECT_TYPE"];
  if (typeof schema !== "string" || typeof name !== "string" || schema === "" || name === "") {
    return undefined;
  }
  return { schema, name, type: typeof type === "string" ? type : "" };
}

/**
 * The object `schema.name` stands for when it is a synonym. Public synonyms
 * sit in schema PUBLIC. Following a synonym only adds to a listing, so a
 * lookup that fails counts as "not a synonym", which is what the listing
 * said before synonyms were followed.
 */
async function readSynonymTarget(
  connection: Connection,
  schema: string,
  name: string,
): Promise<SynonymTarget | undefined> {
  try {
    const result = await connection.query(
      "SELECT OBJECT_SCHEMA, OBJECT_NAME, OBJECT_TYPE FROM SYS.SYNONYMS " +
        "WHERE SCHEMA_NAME = ? AND SYNONYM_NAME = ?",
      [schema, name],
      { autoLimit: false },
    );
    return toSynonymTarget(result.rows[0]);
  } catch {
    return undefined;
  }
}

function objectKey(object: { readonly schema: string; readonly name: string }): string {
  return JSON.stringify([object.schema, object.name]);
}

/** The columns of the object at the end of a synonym chain; `seen` holds the synonyms followed so far. */
async function followSynonym(
  connection: Connection,
  target: SynonymTarget,
  seen: Set<string>,
): Promise<ColumnListing> {
  const columns = await readColumns(connection, target.schema, target.name);
  if (columns.length > 0 || seen.size >= MAX_SYNONYM_HOPS) {
    return { columns, synonymFor: target };
  }
  seen.add(objectKey(target));
  const next = await readSynonymTarget(connection, target.schema, target.name);
  if (next === undefined || seen.has(objectKey(next))) {
    return { columns, synonymFor: target };
  }
  return await followSynonym(connection, next, seen);
}

/**
 * List the columns of a table or view, or, when the name is a synonym (HDI
 * containers reach each other's tables through them), of the object the
 * synonym stands for, naming that object. `SYS.TABLE_COLUMNS` and
 * `SYS.VIEW_COLUMNS` describe no synonym, so it is looked up in
 * `SYS.SYNONYMS` only when the name has no columns of its own.
 */
export async function describeColumns(
  connection: Connection,
  schema: string,
  table: string,
): Promise<ColumnListing> {
  const columns = await readColumns(connection, schema, table);
  if (columns.length > 0) {
    return { columns };
  }
  const target = await readSynonymTarget(connection, schema, table);
  if (target === undefined) {
    return { columns };
  }
  return await followSynonym(connection, target, new Set([objectKey({ schema, name: table })]));
}

/** List the columns of a table or view, or of the object a synonym stands for, ordered by position. */
export async function listColumns(
  connection: Connection,
  schema: string,
  table: string,
): Promise<readonly ColumnInfo[]> {
  return (await describeColumns(connection, schema, table)).columns;
}

/** Describe a table: its catalog entry plus its columns. */
export async function describeTable(
  connection: Connection,
  schema: string,
  table: string,
): Promise<TableDescription> {
  const tables = await listTables(connection, schema);
  const columns = await listColumns(connection, schema, table);
  return {
    table: tables.find((info) => info.name === table),
    columns,
  };
}
