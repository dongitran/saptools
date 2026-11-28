// cspell:words REGEXPR
import { QueryError } from "./errors.js";
import { skipLineComment } from "./sql-scan.js";

export interface MissingObjectName {
  readonly schema?: string;
  readonly name: string;
}

const INVALID_OBJECT_PATTERNS = [
  /invalid\s+(?:table|view|object)\s+name/i,
  /(?:table|view|object)\s+[^\n]*does\s+not\s+exist/i,
  /could\s+not\s+find\s+(?:table|view|object)/i,
];

const STOP_WORDS = new Set([
  "AS",
  "ON",
  "WHERE",
  "SET",
  "VALUES",
  "USING",
  "WHEN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "JOIN",
]);
/** Words that end a FROM entry, so a table they follow has no alias. */
const NOT_AN_ALIAS = new Set([
  ...STOP_WORDS,
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "MINUS",
  "FOR",
  "WITH",
  "INTO",
  "SELECT",
]);
const CTE_FOLLOWERS = new Set(["AS"]);
/** Functions that take a FROM in their argument list (`EXTRACT(YEAR FROM D)`), which names no table. */
const FROM_ARGUMENT_FUNCTIONS = new Set([
  "EXTRACT",
  "TRIM",
  "SUBSTRING_REGEXPR",
  "LOCATE_REGEXPR",
  "OCCURRENCES_REGEXPR",
  "REPLACE_REGEXPR",
]);

type TokenKind = "word" | "quoted" | "dot" | "comma" | "open" | "close" | "other";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
}

export function isInvalidCatalogObjectError(error: unknown): boolean {
  if (!(error instanceof QueryError)) {
    return false;
  }
  if (error.sqlState === "42S02" || error.sqlState === "42S01") {
    return true;
  }
  return INVALID_OBJECT_PATTERNS.some((pattern) => pattern.test(error.message));
}

function skipBlockComment(sql: string, index: number): number {
  let cursor = index + 2;
  while (cursor < sql.length && !(sql[cursor] === "*" && sql[cursor + 1] === "/")) {
    cursor += 1;
  }
  return Math.min(cursor + 2, sql.length);
}

function skipStringLiteral(sql: string, index: number): number {
  let cursor = index + 1;
  while (cursor < sql.length) {
    if (sql[cursor] === "'" && sql[cursor + 1] === "'") {
      cursor += 2;
      continue;
    }
    if (sql[cursor] === "'") {
      return cursor + 1;
    }
    cursor += 1;
  }
  return cursor;
}

function readQuotedIdentifier(sql: string, index: number): { readonly text: string; readonly next: number } {
  let cursor = index + 1;
  let text = "";
  while (cursor < sql.length) {
    if (sql[cursor] === '"' && sql[cursor + 1] === '"') {
      text += '"';
      cursor += 2;
      continue;
    }
    if (sql[cursor] === '"') {
      return { text, next: cursor + 1 };
    }
    text += sql.charAt(cursor);
    cursor += 1;
  }
  return { text, next: cursor };
}

function readBareWord(sql: string, index: number): { readonly text: string; readonly next: number } {
  let cursor = index;
  let text = "";
  while (cursor < sql.length && /[A-Za-z0-9_#$]/.test(sql.charAt(cursor))) {
    text += sql.charAt(cursor);
    cursor += 1;
  }
  return { text, next: cursor };
}

function tokenize(sql: string): readonly Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql.charAt(index);
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "-" && sql[index + 1] === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (char === "/" && sql[index + 1] === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    if (char === "'") {
      index = skipStringLiteral(sql, index);
      continue;
    }
    if (char === '"') {
      const quoted = readQuotedIdentifier(sql, index);
      tokens.push({ kind: "quoted", text: quoted.text });
      index = quoted.next;
      continue;
    }
    if (/[A-Za-z_#$]/.test(char)) {
      const word = readBareWord(sql, index);
      tokens.push({ kind: "word", text: word.text });
      index = word.next;
      continue;
    }
    if (char === ".") {
      tokens.push({ kind: "dot", text: char });
    } else if (char === ",") {
      tokens.push({ kind: "comma", text: char });
    } else if (char === "(") {
      tokens.push({ kind: "open", text: char });
    } else if (char === ")") {
      tokens.push({ kind: "close", text: char });
    } else {
      tokens.push({ kind: "other", text: char });
    }
    index += 1;
  }
  return tokens;
}

/** The keyword a token spells; a quoted identifier is never a keyword. */
function keyword(token: Token | undefined): string {
  return token?.kind === "word" ? token.text.toUpperCase() : "";
}

function isIdentifier(token: Token | undefined): token is Token {
  return token?.kind === "word" || token?.kind === "quoted";
}

/** HANA upper-cases an unquoted identifier and keeps a quoted one exactly as written. */
function resolvedIdentifier(token: Token): string {
  return token.kind === "word" ? token.text.toUpperCase() : token.text;
}

interface NameTokens {
  readonly schema: Token | undefined;
  readonly object: Token;
  readonly next: number;
}

function readNameTokens(
  tokens: readonly Token[],
  start: number,
  allowFollowingParens = false,
): NameTokens | undefined {
  const first = tokens[start];
  if (!isIdentifier(first)) {
    return undefined;
  }
  const second = tokens[start + 2];
  const read: NameTokens =
    tokens[start + 1]?.kind === "dot" && isIdentifier(second)
      ? { schema: first, object: second, next: start + 3 }
      : { schema: undefined, object: first, next: start + 1 };
  if (!allowFollowingParens && tokens[read.next]?.kind === "open") {
    return undefined;
  }
  return read;
}

function spellName(read: NameTokens, spell: (token: Token) => string): MissingObjectName {
  const name = spell(read.object);
  return read.schema === undefined ? { name } : { schema: spell(read.schema), name };
}

/** HANA prints the names in its own error text as stored, so they are kept as printed. */
function firstNameFromText(text: string): MissingObjectName | undefined {
  const tokens = tokenize(text);
  for (let index = 0; index < tokens.length; index += 1) {
    const read = readNameTokens(tokens, index, true);
    if (read !== undefined) {
      return spellName(read, (token) => token.text);
    }
  }
  return undefined;
}

const CLOUD_MISSING_OBJECT_PATTERN = /could\s+not\s+find\s+(?:table\/view|table|view|object)\s/i;
const CLOUD_SCHEMA_MARKER = " in schema ";
const CLOUD_POSITION_SUFFIX_PATTERN = /:\s*line\s+\d/i;

/**
 * HANA Cloud reports error 259 as `invalid table name:  Could not find
 * table/view <name> in schema <schema>: line 1 col 15 (at pos 14)`, printing
 * both names raw (unquoted, case preserved, spaces kept). Plain string slicing
 * keeps this linear on any input.
 */
function missingObjectFromCloudWording(message: string): MissingObjectName | undefined {
  const prefix = CLOUD_MISSING_OBJECT_PATTERN.exec(message);
  if (prefix === null) {
    return undefined;
  }
  const rest = message.slice(prefix.index + prefix[0].length);
  const markerIndex = rest.lastIndexOf(CLOUD_SCHEMA_MARKER);
  if (markerIndex === -1) {
    return undefined;
  }
  const name = rest.slice(0, markerIndex).trim();
  const afterMarker = rest.slice(markerIndex + CLOUD_SCHEMA_MARKER.length);
  const suffixIndex = afterMarker.search(CLOUD_POSITION_SUFFIX_PATTERN);
  const schema = (suffixIndex === -1 ? afterMarker : afterMarker.slice(0, suffixIndex)).trim();
  if (name.length === 0 || schema.length === 0) {
    return undefined;
  }
  return { schema, name };
}

export function extractMissingObjectNameFromError(error: unknown): MissingObjectName | undefined {
  if (!(error instanceof QueryError)) {
    return undefined;
  }

  const message = error.message;
  if (CLOUD_MISSING_OBJECT_PATTERN.test(message)) {
    // Never fall through: the older patterns would read the word "Could" as the name.
    return missingObjectFromCloudWording(message);
  }
  const invalidName = /invalid\s+(?:table|view|object)\s+name\s*:?\s*(.+)$/i.exec(message);
  if (invalidName?.[1] !== undefined) {
    return firstNameFromText(invalidName[1]);
  }

  const missingObject = /(?:table|view|object)\s+(.+?)\s+(?:does\s+not\s+exist|not\s+found)/i.exec(message);
  if (missingObject?.[1] !== undefined) {
    return firstNameFromText(missingObject[1]);
  }

  return undefined;
}

/** CTE names as HANA resolves them, so a reference matches only the CTE HANA would use. */
function cteNames(tokens: readonly Token[]): ReadonlySet<string> {
  const names = new Set<string>();
  if (keyword(tokens[0]) !== "WITH") {
    return names;
  }

  let depth = 0;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (depth === 0 && keyword(token) === "SELECT") {
      break;
    }
    if (depth === 0 && isIdentifier(token) && CTE_FOLLOWERS.has(keyword(tokens[index + 1]))) {
      names.add(resolvedIdentifier(token));
    }
    if (token?.kind === "open") {
      depth += 1;
    } else if (token?.kind === "close" && depth > 0) {
      depth -= 1;
    }
  }
  return names;
}

/** The FROM keywords that sit directly inside `EXTRACT(...)`, `TRIM(...)` and the like. */
function argumentFromIndexes(tokens: readonly Token[]): ReadonlySet<number> {
  const indexes = new Set<number>();
  const enclosingTakesFrom: boolean[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind === "open") {
      enclosingTakesFrom.push(FROM_ARGUMENT_FUNCTIONS.has(keyword(tokens[index - 1])));
    } else if (token?.kind === "close") {
      enclosingTakesFrom.pop();
    } else if (enclosingTakesFrom.at(-1) === true && keyword(token) === "FROM") {
      indexes.add(index);
    }
  }
  return indexes;
}

function introducesTable(tokens: readonly Token[], index: number): boolean {
  const word = keyword(tokens[index]);
  const previous = keyword(tokens[index - 1]);
  switch (word) {
    case "FROM":
    case "JOIN":
      return true;
    case "UPDATE":
      return previous !== "FOR";
    case "INTO":
      return previous === "INSERT" || previous === "MERGE";
    case "TABLE":
      return previous === "TRUNCATE";
    case "UPSERT":
    case "REPLACE":
      // Only as the statement's own verb: REPLACE elsewhere is the string function.
      return index === 0;
    case "USING":
      return keyword(tokens[0]) === "MERGE";
    default:
      return false;
  }
}

/** Targets that a column list may follow: `INSERT INTO T (A)`, `UPSERT T (A)`. */
const TARGETS_WITH_COLUMN_LIST = new Set(["INTO", "UPSERT", "REPLACE"]);

interface AliasRead {
  readonly alias: string | undefined;
  readonly next: number;
}

/** A table's `AS alias` or bare alias, as HANA resolves it, and the index after it. */
function readAlias(tokens: readonly Token[], index: number): AliasRead {
  const token = tokens[index];
  if (keyword(token) === "AS") {
    const alias = tokens[index + 1];
    return isIdentifier(alias)
      ? { alias: resolvedIdentifier(alias), next: index + 2 }
      : { alias: undefined, next: index };
  }
  if (!isIdentifier(token) || NOT_AN_ALIAS.has(keyword(token))) {
    return { alias: undefined, next: index };
  }
  return { alias: resolvedIdentifier(token), next: index + 1 };
}

/** The index after the parenthesized group that opens at `open`. */
function afterGroup(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    const kind = tokens[index]?.kind;
    if (kind === "open") {
      depth += 1;
    } else if (kind === "close") {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return tokens.length;
}

interface TableReference {
  readonly position: number;
  readonly name: MissingObjectName;
  readonly alias: string | undefined;
  /** The keyword the table follows (FROM, JOIN, INTO, USING, ...). */
  readonly introducedBy?: string;
}

interface ListEntry {
  readonly reference: TableReference | undefined;
  readonly next: number;
}

/**
 * One entry of a FROM list: a table, or a derived table or table function,
 * which is stepped over (a FROM inside it is read where it appears).
 */
function readListEntry(
  tokens: readonly Token[],
  start: number,
  allowFollowingParens: boolean,
): ListEntry | undefined {
  const read = readNameTokens(tokens, start, allowFollowingParens);
  if (read !== undefined) {
    if (read.schema === undefined && STOP_WORDS.has(keyword(read.object))) {
      return undefined;
    }
    const alias = readAlias(tokens, read.next);
    const reference = { position: start, name: spellName(read, resolvedIdentifier), alias: alias.alias };
    return { reference, next: alias.next };
  }
  const open = readNameTokens(tokens, start, true)?.next ?? start;
  if (tokens[open]?.kind !== "open") {
    return undefined;
  }
  return { reference: undefined, next: readAlias(tokens, afterGroup(tokens, open)).next };
}

/** The tables named right after FROM, JOIN, UPDATE, INTO, TABLE, UPSERT, REPLACE or USING, through a comma list. */
function referenceList(tokens: readonly Token[], keywordIndex: number): readonly TableReference[] {
  const references: TableReference[] = [];
  const introducedBy = keyword(tokens[keywordIndex]);
  const takesColumnList = TARGETS_WITH_COLUMN_LIST.has(introducedBy);
  let entry = readListEntry(tokens, keywordIndex + 1, takesColumnList);
  while (entry !== undefined) {
    if (entry.reference !== undefined) {
      references.push({ ...entry.reference, introducedBy });
    }
    entry =
      tokens[entry.next]?.kind === "comma" ? readListEntry(tokens, entry.next + 1, false) : undefined;
  }
  return references;
}

function tableReferences(sql: string): readonly TableReference[] {
  const tokens = tokenize(sql.replace(/^;+|;+$/g, ""));
  const ctes = cteNames(tokens);
  const argumentFromKeywords = argumentFromIndexes(tokens);
  const references: TableReference[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (argumentFromKeywords.has(index) || !introducesTable(tokens, index)) {
      continue;
    }
    for (const reference of referenceList(tokens, index)) {
      if (reference.name.schema !== undefined || !ctes.has(reference.name.name)) {
        references.push(reference);
      }
    }
  }
  return references.sort((left, right) => left.position - right.position);
}

/**
 * Every table or view a statement names, in order of appearance, as HANA
 * resolves the names (unquoted ones upper-cased). CTE references are left out;
 * an unqualified name has no schema, which means the connection's schema.
 */
export function extractReferencedObjectNames(sql: string): readonly MissingObjectName[] {
  return tableReferences(sql).map((reference) => reference.name);
}

export interface ReferencedTable extends MissingObjectName {
  /** The alias the statement gives the table, as HANA resolves it. */
  readonly alias?: string;
}

/** {@link extractReferencedObjectNames} with the alias each table is given. */
export function extractReferencedTables(sql: string): readonly ReferencedTable[] {
  return tableReferences(sql).map(({ name, alias }) => (alias === undefined ? name : { ...name, alias }));
}

function tableName(table: MissingObjectName): MissingObjectName {
  return table.schema === undefined ? { name: table.name } : { schema: table.schema, name: table.name };
}

/** The table a column qualifier names: `schema.table`, else an alias, then a table name, exactly and then in any case. */
function qualifiedTable(
  tables: readonly ReferencedTable[],
  qualifier: readonly string[],
): MissingObjectName | undefined {
  const [first, second] = qualifier.slice(-2);
  if (first === undefined) {
    return undefined;
  }
  if (second !== undefined) {
    return { schema: first, name: second };
  }
  const folded = first.toUpperCase();
  return (
    tables.find((table) => table.alias === first) ??
    tables.find((table) => table.name === first) ??
    tables.find((table) => table.alias?.toUpperCase() === folded) ??
    tables.find((table) => table.name.toUpperCase() === folded)
  );
}

/**
 * The tables an invalid column can belong to: the one its qualifier names (an
 * alias, a table, or `schema.table`), else every table the statement names,
 * each once, in order.
 */
export function tablesForColumn(sql: string, qualifier: readonly string[]): readonly MissingObjectName[] {
  const tables = extractReferencedTables(sql);
  const named = qualifiedTable(tables, qualifier);
  if (named !== undefined) {
    return [tableName(named)];
  }
  const distinct: MissingObjectName[] = [];
  for (const table of tables) {
    if (!distinct.some((seen) => seen.schema === table.schema && seen.name === table.name)) {
      distinct.push(tableName(table));
    }
  }
  return distinct;
}

/** The last table a statement names: the one a failing statement most likely got wrong. */
export function extractMissingObjectName(sql: string): MissingObjectName | undefined {
  // A MERGE source is read, but the statement's own tables are the likelier miss.
  return tableReferences(sql).findLast((reference) => reference.introducedBy !== "USING")?.name;
}

export interface InvalidColumnReference {
  /** What the statement wrote before the column, as HANA printed it: an alias, a table, or schema and table. */
  readonly qualifier: readonly string[];
  readonly name: string;
}

const INVALID_COLUMN_PATTERN = /invalid\s+column\s+name\s*:\s*/i;

/** The parts of `A.B.C`, any of them quoted, or `undefined` for any other text. */
function dottedName(text: string): readonly string[] | undefined {
  const tokens = tokenize(text);
  const parts = tokens.filter((_token, index) => index % 2 === 0);
  const dots = tokens.filter((_token, index) => index % 2 === 1);
  const wellFormed =
    parts.length === dots.length + 1 && parts.every(isIdentifier) && dots.every((dot) => dot.kind === "dot");
  return wellFormed ? parts.map((part) => part.text) : undefined;
}

/**
 * HANA error 260 names the column as the statement wrote it, qualifier and
 * all (`invalid column name: M.IDD: line 1 col 8 (at pos 7)`). A name HANA
 * prints raw that is no dotted name (`my col`) is kept whole.
 */
export function extractInvalidColumnReferenceFromError(error: unknown): InvalidColumnReference | undefined {
  if (!(error instanceof QueryError)) {
    return undefined;
  }
  const prefix = INVALID_COLUMN_PATTERN.exec(error.message);
  if (prefix === null) {
    return undefined;
  }
  const rest = error.message.slice(prefix.index + prefix[0].length);
  const suffixIndex = rest.search(CLOUD_POSITION_SUFFIX_PATTERN);
  const text = (suffixIndex === -1 ? (rest.split(":")[0] ?? "") : rest.slice(0, suffixIndex)).trim();
  if (text.length === 0) {
    return undefined;
  }
  const parts = dottedName(text);
  const name = parts?.at(-1);
  return parts === undefined || name === undefined
    ? { qualifier: [], name: text }
    : { qualifier: parts.slice(0, -1), name };
}

/** The invalid column's own name, without the alias or table written before it. */
export function extractInvalidColumnNameFromError(error: unknown): string | undefined {
  return extractInvalidColumnReferenceFromError(error)?.name;
}
