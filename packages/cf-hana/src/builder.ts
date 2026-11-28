import { QueryError } from "./errors.js";
import { qualifiedName, quoteIdentifier } from "./statements.js";
import type { BuiltStatement, SelectSpec, SqlParam } from "./types.js";

interface WhereClause {
  readonly clause: string;
  readonly params: readonly SqlParam[];
}

/** A filter as it can arrive at run time: an untyped caller can leave a column's value undefined. */
type FilterInput = Readonly<Record<string, SqlParam | undefined>>;

/**
 * An undefined value would be bound as a parameter that matches no row, so a
 * read would silently find nothing; `null` is the value that means IS NULL.
 */
function filterEntries(where: FilterInput): readonly (readonly [string, SqlParam])[] {
  return Object.entries(where).map(([column, value]) => {
    if (value === undefined) {
      throw new QueryError(
        `WHERE filter value for ${JSON.stringify(column)} is undefined; ` +
          "use null to match NULL, or leave the column out",
      );
    }
    return [column, value] as const;
  });
}

/** Column values for INSERT/UPDATE; an undefined one would silently be written as NULL. */
function valueEntries(
  statement: "INSERT" | "UPDATE",
  values: FilterInput,
): readonly (readonly [string, SqlParam])[] {
  return Object.entries(values).map(([column, value]) => {
    if (value === undefined) {
      throw new QueryError(
        `${statement} value for ${JSON.stringify(column)} is undefined; ` +
          "use null to write NULL, or leave the column out",
      );
    }
    return [column, value] as const;
  });
}

function buildWhere(where: FilterInput | undefined): WhereClause {
  if (where === undefined) {
    return { clause: "", params: [] };
  }
  const entries = filterEntries(where);
  if (entries.length === 0) {
    return { clause: "", params: [] };
  }
  // `= NULL` is never true in SQL, so a null filter value needs IS NULL.
  const conditions = entries.map(([column, value]) =>
    value === null ? `${quoteIdentifier(column)} IS NULL` : `${quoteIdentifier(column)} = ?`,
  );
  return {
    clause: ` WHERE ${conditions.join(" AND ")}`,
    params: entries.flatMap(([, value]) => (value === null ? [] : [value])),
  };
}

/**
 * LIMIT and OFFSET are written into the SQL text, not bound, so only a
 * non-negative whole number may reach it; anything else (a string from an
 * untyped caller, NaN) would be pasted in verbatim.
 */
function pagingValue(name: "limit" | "offset", value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
    throw new QueryError(`${name} must be a whole number of 0 or more; received ${shown}`);
  }
  return String(value);
}

/** Build a parameterized `SELECT` statement from a typed spec. */
export function buildSelect(spec: SelectSpec): BuiltStatement {
  const columns =
    spec.columns === undefined || spec.columns.length === 0
      ? "*"
      : spec.columns.map((column) => quoteIdentifier(column)).join(", ");
  const where = buildWhere(spec.where);
  const clauses: string[] = [
    `SELECT ${columns} FROM ${qualifiedName(spec.schema, spec.table)}${where.clause}`,
  ];

  if (spec.orderBy !== undefined && spec.orderBy.length > 0) {
    clauses.push(`ORDER BY ${spec.orderBy.map((column) => quoteIdentifier(column)).join(", ")}`);
  }
  if (spec.limit !== undefined) {
    clauses.push(`LIMIT ${pagingValue("limit", spec.limit)}`);
  }
  if (spec.offset !== undefined) {
    if (spec.limit === undefined) {
      throw new QueryError("offset needs a limit: HANA accepts OFFSET only after LIMIT");
    }
    clauses.push(`OFFSET ${pagingValue("offset", spec.offset)}`);
  }

  return { sql: clauses.join(" "), params: where.params };
}

/** Build a parameterized `SELECT COUNT(*)` statement. */
export function buildCount(
  spec: Pick<SelectSpec, "schema" | "table" | "where">,
): BuiltStatement {
  const where = buildWhere(spec.where);
  return {
    sql: `SELECT COUNT(*) AS "COUNT" FROM ${qualifiedName(spec.schema, spec.table)}${where.clause}`,
    params: where.params,
  };
}

/** Build a parameterized single-row `INSERT` statement. */
export function buildInsert(
  schema: string,
  table: string,
  values: Readonly<Record<string, SqlParam>>,
): BuiltStatement {
  const entries = valueEntries("INSERT", values);
  if (entries.length === 0) {
    throw new QueryError("INSERT requires at least one column value");
  }
  const columns = entries.map(([column]) => quoteIdentifier(column)).join(", ");
  const placeholders = entries.map(() => "?").join(", ");
  return {
    sql: `INSERT INTO ${qualifiedName(schema, table)} (${columns}) VALUES (${placeholders})`,
    params: entries.map(([, value]) => value),
  };
}

/** Build a parameterized `UPDATE` statement. A non-empty `where` is required. */
export function buildUpdate(
  schema: string,
  table: string,
  values: Readonly<Record<string, SqlParam>>,
  where: Readonly<Record<string, SqlParam>>,
): BuiltStatement {
  const assigned = valueEntries("UPDATE", values);
  if (assigned.length === 0) {
    throw new QueryError("UPDATE requires at least one column value");
  }
  const whereClause = buildWhere(where);
  if (whereClause.clause === "") {
    throw new QueryError("UPDATE requires a non-empty WHERE filter to avoid a full-table write");
  }
  const assignments = assigned
    .map(([column]) => `${quoteIdentifier(column)} = ?`)
    .join(", ");
  return {
    sql: `UPDATE ${qualifiedName(schema, table)} SET ${assignments}${whereClause.clause}`,
    params: [...assigned.map(([, value]) => value), ...whereClause.params],
  };
}

/** Build a parameterized `DELETE` statement. A non-empty `where` is required. */
export function buildDelete(
  schema: string,
  table: string,
  where: Readonly<Record<string, SqlParam>>,
): BuiltStatement {
  const whereClause = buildWhere(where);
  if (whereClause.clause === "") {
    throw new QueryError("DELETE requires a non-empty WHERE filter to avoid a full-table delete");
  }
  return {
    sql: `DELETE FROM ${qualifiedName(schema, table)}${whereClause.clause}`,
    params: whereClause.params,
  };
}
