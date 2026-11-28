import { skipLineComment } from "./sql-scan.js";

export interface TopLevelToken {
  readonly keyword: string;
  readonly start: number;
  readonly end: number;
}

export interface ParsedTarget {
  readonly sql: string;
  /** The identifier parts as written (a quoted part keeps its quotes), schema first. */
  readonly parts: readonly string[];
  readonly reference: string;
  readonly end: number;
}

function isIdentifierChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_$#]/.test(char);
}

function skipQuotedText(sql: string, index: number): number {
  const quote = sql[index];
  let cursor = index + 1;
  while (cursor < sql.length) {
    if (sql[cursor] === quote) {
      if (sql[cursor + 1] === quote) {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  return cursor;
}

function skipBlockComment(sql: string, index: number): number {
  let cursor = index + 2;
  while (cursor < sql.length && !(sql[cursor] === "*" && sql[cursor + 1] === "/")) {
    cursor += 1;
  }
  return Math.min(cursor + 2, sql.length);
}

function skipNonCode(sql: string, index: number): number | undefined {
  const char = sql[index];
  if (char === "'" || char === '"') {
    return skipQuotedText(sql, index);
  }
  if (char === "-" && sql[index + 1] === "-") {
    return skipLineComment(sql, index);
  }
  if (char === "/" && sql[index + 1] === "*") {
    return skipBlockComment(sql, index);
  }
  return undefined;
}

export function skipTrivia(sql: string, start: number, end: number): number {
  let index = start;
  while (index < end) {
    if (/\s/.test(sql.charAt(index))) {
      index += 1;
      continue;
    }
    if (sql[index] === "-" && sql[index + 1] === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (sql[index] === "/" && sql[index + 1] === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    break;
  }
  return index;
}

export function readIdentifierPart(
  sql: string,
  start: number,
  end: number,
): { readonly sql: string; readonly end: number } | undefined {
  const index = skipTrivia(sql, start, end);
  if (index >= end) {
    return undefined;
  }
  if (sql[index] === '"') {
    const next = skipQuotedText(sql, index);
    return next <= end && sql[next - 1] === '"'
      ? { sql: sql.slice(index, next), end: next }
      : undefined;
  }
  if (!/[A-Za-z_#$]/.test(sql.charAt(index))) {
    return undefined;
  }
  let next = index + 1;
  while (next < end && /[A-Za-z0-9_#$]/.test(sql.charAt(next))) {
    next += 1;
  }
  return { sql: sql.slice(index, next), end: next };
}

export function readQualifiedTarget(
  sql: string,
  start: number,
  end: number,
): ParsedTarget | undefined {
  const first = readIdentifierPart(sql, start, end);
  if (first === undefined) {
    return undefined;
  }
  const parts = [first.sql];
  let cursor = first.end;
  while (parts.length < 3) {
    const dot = skipTrivia(sql, cursor, end);
    if (sql[dot] !== ".") {
      break;
    }
    const part = readIdentifierPart(sql, dot + 1, end);
    if (part === undefined) {
      return undefined;
    }
    parts.push(part.sql);
    cursor = part.end;
  }
  return { sql: parts.join("."), parts, reference: parts.at(-1) ?? first.sql, end: cursor };
}

/** How HANA compares an identifier part: unquoted ones upper-cased, quoted ones exactly. */
export function normalizeIdentifier(part: string): string {
  return part.startsWith('"') ? part.slice(1, -1).replace(/""/g, '"') : part.toUpperCase();
}

/** Whether `sql` ends inside a `--` comment, so text appended to it would be commented out. */
export function endsInsideLineComment(sql: string): boolean {
  let index = 0;
  while (index < sql.length) {
    const startsLineComment = sql[index] === "-" && sql[index + 1] === "-";
    const skipped = skipNonCode(sql, index);
    if (skipped === undefined) {
      index += 1;
      continue;
    }
    if (startsLineComment && skipped >= sql.length) {
      return true;
    }
    index = skipped;
  }
  return false;
}

/** Whether every `(` outside strings and comments is closed, and no `)` comes before its `(`. */
export function hasBalancedParens(sql: string): boolean {
  let depth = 0;
  let index = 0;
  while (index < sql.length) {
    const skipped = skipNonCode(sql, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (sql[index] === "(") {
      depth += 1;
    } else if (sql[index] === ")") {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    }
    index += 1;
  }
  return depth === 0;
}

/** The index just past the trivia after the `)` that closes the `(` at `open`. */
function skipParenthesized(sql: string, open: number, end: number): number | undefined {
  const close = findTopLevelChar(sql, ")", open + 1, end);
  return close === undefined ? undefined : skipTrivia(sql, close + 1, end);
}

/** Skip one CTE's `[(columns)] AS (query)` after its name; `undefined` when it is not that. */
function skipCteDefinition(sql: string, start: number, end: number): number | undefined {
  let cursor = skipTrivia(sql, start, end);
  if (sql[cursor] === "(") {
    const afterColumns = skipParenthesized(sql, cursor, end);
    if (afterColumns === undefined) {
      return undefined;
    }
    cursor = afterColumns;
  }
  if (!isKeywordAt(sql, cursor, "AS")) {
    return undefined;
  }
  cursor = skipTrivia(sql, cursor + "AS".length, end);
  return sql[cursor] === "(" ? skipParenthesized(sql, cursor, end) : undefined;
}

/**
 * The names a `WITH` list defines, read from `start` (just past `WITH`) to
 * `end` (where the statement after the list starts), as written. `undefined`
 * when the text is not a comma-separated list of `name [(columns)] AS (query)`.
 */
export function readCteNames(sql: string, start: number, end: number): readonly string[] | undefined {
  const names: string[] = [];
  let cursor = start;
  for (;;) {
    const name = readIdentifierPart(sql, cursor, end);
    const afterQuery = name === undefined ? undefined : skipCteDefinition(sql, name.end, end);
    if (name === undefined || afterQuery === undefined) {
      return undefined;
    }
    names.push(name.sql);
    if (sql[afterQuery] !== ",") {
      return afterQuery === end ? names : undefined;
    }
    cursor = afterQuery + 1;
  }
}

export function topLevelTokens(sql: string): readonly TopLevelToken[] {
  const tokens: TopLevelToken[] = [];
  let index = 0;
  let depth = 0;
  while (index < sql.length) {
    const skipped = skipNonCode(sql, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    const char = sql.charAt(index);
    if (char === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (!/[A-Za-z_#$]/.test(char)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < sql.length && /[A-Za-z0-9_#$]/.test(sql.charAt(end))) {
      end += 1;
    }
    if (depth === 0) {
      tokens.push({ keyword: sql.slice(index, end).toUpperCase(), start: index, end });
    }
    index = end;
  }
  return tokens;
}

export function findToken(
  tokens: readonly TopLevelToken[],
  keyword: string,
  start = 0,
): number | undefined {
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index]?.keyword === keyword) {
      return index;
    }
  }
  return undefined;
}

/** Whether the whole word `keyword` (upper-case) starts at `index`, in any letter case. */
export function isKeywordAt(sql: string, index: number, keyword: string): boolean {
  const end = index + keyword.length;
  return (
    sql.slice(index, end).toUpperCase() === keyword &&
    !isIdentifierChar(sql[index - 1]) &&
    !isIdentifierChar(sql[end])
  );
}

export function findTopLevelKeyword(
  sql: string,
  keyword: string,
  startIndex = 0,
): number | undefined {
  let index = startIndex;
  let depth = 0;
  while (index < sql.length) {
    const skipped = skipNonCode(sql, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    const char = sql[index];
    if (char === "(") {
      depth += 1;
    } else if (char === ")" && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && isKeywordAt(sql, index, keyword)) {
      return index;
    }
    index += 1;
  }
  return undefined;
}

export function findTopLevelChar(
  sql: string,
  target: string,
  startIndex: number,
  endIndex: number,
): number | undefined {
  let index = startIndex;
  let depth = 0;
  while (index < endIndex) {
    const skipped = skipNonCode(sql, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    const char = sql[index];
    if (char === target && depth === 0) {
      return index;
    }
    if (char === "(") {
      depth += 1;
    } else if (char === ")" && depth > 0) {
      depth -= 1;
    }
    index += 1;
  }
  return undefined;
}
