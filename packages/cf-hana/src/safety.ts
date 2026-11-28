// cspell:words NEXTVAL
import { DestructiveStatementError, ReadOnlyViolationError } from "./errors.js";
import { chainReplacesRoutine, chainRunsAnonymousBlock } from "./routine-carve-out.js";
import {
  isIdentifierChar,
  keywordAt,
  skipLineComment,
  skipWhitespace,
  skipWhitespaceAndComments,
} from "./sql-scan.js";
import {
  classifyStatement,
  firstKeyword,
  hasMultipleStatements,
  hasTopLevelKeyword,
  maskIgnoredSqlText,
  multiStatementReason,
  resolveWithStatement,
  skipBlockComment,
  skipQuotedText,
} from "./statements.js";
import type { StatementKind } from "./types.js";

/** DDL that destroys or renames what exists: dependents break and nothing is backed up. */
const DESTRUCTIVE_DDL_KEYWORDS = new Set(["DROP", "TRUNCATE", "ALTER", "RENAME"]);
const UNSCOPED_WRITE_KEYWORDS = new Set(["UPDATE", "DELETE"]);
/**
 * Statements whose effect the guard cannot inspect or back up: a procedure
 * call, an anonymous `DO BEGIN ... END` block, dynamic SQL (`EXEC`,
 * `EXECUTE IMMEDIATE`), an `IMPORT` (which can replace whole objects), and a
 * privilege change (`GRANT`, `REVOKE`).
 */
const OPAQUE_WRITE_KEYWORDS = new Set(["CALL", "DO", "EXEC", "EXECUTE", "IMPORT", "GRANT", "REVOKE"]);

/** `CREATE OR REPLACE ...` drops whatever object already has that name. */
function replacesExistingObject(sql: string): boolean {
  const create = keywordAt(sql, 0);
  if (create.keyword !== "CREATE") {
    return false;
  }
  const or = keywordAt(sql, create.end);
  return or.keyword === "OR" && keywordAt(sql, or.end).keyword === "REPLACE";
}

/** `(SELECT ...)` or `((WITH ...))`: a read wrapped in parentheses, whose leading keyword is inside them. */
function isParenthesizedRead(sql: string): boolean {
  let index = skipWhitespaceAndComments(sql, 0);
  if (sql.charAt(index) !== "(") {
    return false;
  }
  while (sql.charAt(index) === "(") {
    index = skipWhitespaceAndComments(sql, index + 1);
  }
  const { keyword } = keywordAt(sql, index);
  return keyword === "SELECT" || keyword === "WITH";
}

/**
 * A statement whose real shape the guard cannot see: no leading keyword at
 * all (a leading `;`, an ODBC escape such as `{call P()}` that the server
 * expands itself, a character the scanner does not read as whitespace),
 * except a parenthesized read. Fail closed, as for an unresolved WITH.
 */
function hasNoReadableKeyword(sql: string, keyword: string): boolean {
  return keyword === "" && !isParenthesizedRead(sql);
}

export type GuardViolation = "read-only" | "destructive" | "multi-statement";

export interface GuardConfig {
  readonly readOnly: boolean;
  readonly allowDestructive: boolean;
}

export interface GuardDecision {
  readonly allowed: boolean;
  readonly destructive: boolean;
  readonly violation: GuardViolation | undefined;
  readonly reason: string | undefined;
}

export interface StatementInspection {
  readonly kind: StatementKind;
  readonly destructive: boolean;
  /** True when `sql` contains more than one genuine top-level statement. */
  readonly multiStatement: boolean;
}

export interface AutoLimitResult {
  readonly sql: string;
  readonly applied: boolean;
  readonly requestedLimit?: number;
}

function isUnconditionalMergeDelete(sql: string): boolean {
  return /\bWHEN\s+MATCHED\s+THEN\s+DELETE\b/i.test(maskIgnoredSqlText(sql));
}

function isMalformedReplace(sql: string): boolean {
  return (
    !hasTopLevelKeyword(sql, "VALUES") &&
    !hasTopLevelKeyword(sql, "SELECT") &&
    !hasTopLevelKeyword(sql, "WITH")
  );
}

/** Index just past the last SQL token that is not whitespace, a comment, or a `;`. */
function lastCodeEnd(sql: string): number {
  let codeEnd = 0;
  let index = 0;
  while (index < sql.length) {
    const char = sql.charAt(index);
    if (char === "'" || char === '"') {
      index = skipQuotedText(sql, index);
      codeEnd = index;
      continue;
    }
    if (char === "-" && sql.charAt(index + 1) === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (char === "/" && sql.charAt(index + 1) === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    index += 1;
    if (char !== ";" && char.trim().length > 0) {
      codeEnd = index;
    }
  }
  return codeEnd;
}

/** The comments after `start` with their spacing, statement separators dropped. */
function trailingComments(sql: string, start: number): string {
  let comments = "";
  let index = start;
  while (index < sql.length) {
    const char = sql.charAt(index);
    const isLineComment = char === "-" && sql.charAt(index + 1) === "-";
    if (isLineComment || (char === "/" && sql.charAt(index + 1) === "*")) {
      const end = isLineComment ? skipLineComment(sql, index) : skipBlockComment(sql, index);
      comments += sql.slice(index, end);
      index = end;
      continue;
    }
    if (char !== ";") {
      comments += char;
    }
    index += 1;
  }
  return comments.trim();
}

/**
 * Append the LIMIT right after the last real token: trailing `;` separators are
 * dropped and every trailing comment follows the LIMIT, so a `--` comment can
 * never swallow it.
 */
function appendLimit(sql: string, limit: number): string {
  const codeEnd = lastCodeEnd(sql);
  const comments = trailingComments(sql, codeEnd);
  const limited = `${sql.slice(0, codeEnd)} LIMIT ${String(limit)}`;
  return comments.length === 0 ? limited : `${limited} ${comments}`;
}

/** Inspect a statement's kind and whether it is destructive. */
export function inspectStatement(sql: string): StatementInspection {
  // Checked before classifyStatement is even consulted: a genuine second
  // top-level statement after a ';' means the real shape of "everything
  // past the first statement" cannot be vouched for at all, regardless of
  // what the first statement looks like on its own. See evaluateGuard,
  // which treats this as unconditional - not overridable by
  // --allow-destructive, unlike an ordinary destructive classification.
  if (hasMultipleStatements(sql)) {
    return { kind: "unknown", destructive: true, multiStatement: true };
  }

  const kind = classifyStatement(sql);
  const leading = firstKeyword(sql);
  // For a WITH-led statement, every destructive check below must reason
  // about the real DML verb after the CTE definitions, not "WITH" itself -
  // both for which keyword to check, and (via `tail`) so a check like
  // isMalformedReplace's own `hasTopLevelKeyword(sql, "WITH")` cannot be
  // trivially (and wrongly) satisfied by the statement's own leading WITH.
  const withResolved = leading === "WITH" ? resolveWithStatement(sql) : undefined;
  const keyword = withResolved?.keyword ?? leading;
  const tail = withResolved === undefined ? sql : sql.slice(withResolved.index);

  if (kind === "ddl") {
    // A routine chain that also runs an anonymous block writes what it likes.
    return {
      kind,
      destructive:
        DESTRUCTIVE_DDL_KEYWORDS.has(keyword) ||
        replacesExistingObject(tail) ||
        chainRunsAnonymousBlock(sql) ||
        chainReplacesRoutine(sql),
      multiStatement: false,
    };
  }
  if (kind === "dml") {
    const destructive =
      (UNSCOPED_WRITE_KEYWORDS.has(keyword) && !hasTopLevelKeyword(tail, "WHERE")) ||
      (keyword === "MERGE" && isUnconditionalMergeDelete(tail)) ||
      (keyword === "REPLACE" && isMalformedReplace(tail));
    return {
      kind,
      destructive,
      multiStatement: false,
    };
  }
  if (kind === "unknown") {
    // Only an *unresolved* WITH-led statement (its CTE-list failed to parse
    // at all - see resolveWithStatement) falls back to destructive here; a
    // WITH-led statement that resolves fine but whose real trailing keyword
    // is simply an unrecognized, non-CALL kind (e.g. EXPLAIN) must match its
    // bare equivalent, not be swept into this fallback just because the
    // statement happens to start with WITH. Fail closed and require explicit
    // authorization only when the shape genuinely could not be determined:
    // this is a safety net independent of the parser's own correctness, not
    // a substitute for fixing a specific parsing gap when one is found.
    const unresolvedWith = leading === "WITH" && withResolved === undefined;
    return {
      kind,
      destructive:
        OPAQUE_WRITE_KEYWORDS.has(keyword) || unresolvedWith || hasNoReadableKeyword(sql, keyword),
      multiStatement: false,
    };
  }
  return { kind, destructive: false, multiStatement: false };
}

function isLockClause(words: readonly string[], index: number): boolean {
  if (words[index] !== "FOR") {
    return false;
  }
  const next = words[index + 1];
  return next === "UPDATE" || (next === "SHARE" && words[index + 2] === "LOCK");
}

function previousNonSpaceIndex(masked: string, end: number): number {
  let index = end - 1;
  while (index >= 0 && /\s/.test(masked.charAt(index))) {
    index -= 1;
  }
  return index;
}

/**
 * `{call P()}` or `{?= call F()}`: an ODBC escape the server turns into a
 * procedure call. Only spacing and punctuation may stand between the `{` and
 * CALL, so `{fn ...}`, `{d ...}` and `{ts ...}` escapes never match.
 */
function isCallEscape(masked: string, entry: SqlWord): boolean {
  if (entry.word !== "CALL") {
    return false;
  }
  let index = entry.start - 1;
  while (index >= 0) {
    const char = masked.charAt(index);
    if (char === "{") {
      return true;
    }
    if (char === "}" || isIdentifierChar(char)) {
      return false;
    }
    index -= 1;
  }
  return false;
}

/** `seq.NEXTVAL`, as a whole word: `NEXTVAL$` and `NEXTVAL#` are other HANA identifiers. */
function isNextval(masked: string, entry: SqlWord): boolean {
  return entry.word === "NEXTVAL" && masked.charAt(previousNonSpaceIndex(masked, entry.start)) === ".";
}

/**
 * A read that still changes database state: `FOR UPDATE`/`FOR SHARE LOCK`
 * takes row locks other sessions' writes wait for, `SELECT ... INTO` writes
 * its result, a `{call ...}` escape runs a procedure, and `NEXTVAL` advances a
 * sequence. Read-only mode promises none of this happens, so every depth is
 * checked: a subquery, CTE, or set-operation branch does it just the same.
 */
function readSideEffect(sql: string): string | undefined {
  const masked = maskIgnoredSqlText(sql);
  const entries = maskedWords(masked);
  const words = entries.map((entry) => entry.word);
  if (words.some((_word, index) => isLockClause(words, index))) {
    return "SELECT ... FOR UPDATE/FOR SHARE LOCK, which locks the rows it reads";
  }
  if (words.includes("INTO")) {
    return "SELECT ... INTO, which writes its result";
  }
  if (entries.some((entry) => isCallEscape(masked, entry))) {
    return "an ODBC {call ...} escape, which runs a procedure";
  }
  return entries.some((entry) => isNextval(masked, entry))
    ? "NEXTVAL, which advances the sequence"
    : undefined;
}

const UNRESOLVED_WITH_REASON =
  "read-only mode cannot tell whether this WITH statement is a read because its CTE list does not parse";

function readOnlyRefusal(sql: string, kind: StatementKind): string {
  if (kind !== "unknown") {
    return `read-only mode blocks ${kind.toUpperCase()} statements`;
  }
  return firstKeyword(sql) === "WITH" && resolveWithStatement(sql) === undefined
    ? UNRESOLVED_WITH_REASON
    : "read-only mode only permits SELECT/WITH statements";
}

/** Decide whether a statement may run under the given safety configuration. */
export function evaluateGuard(sql: string, config: GuardConfig): GuardDecision {
  const inspection = inspectStatement(sql);

  // Unconditional: unlike an ordinary destructive classification, this is
  // never overridable by --allow-destructive (nor is it read-only-specific),
  // since the real shape of the smuggled content is simply unknown.
  if (inspection.multiStatement) {
    return {
      allowed: false,
      destructive: true,
      violation: "multi-statement",
      reason: multiStatementReason(sql),
    };
  }

  if (config.readOnly && inspection.kind !== "select") {
    return {
      allowed: false,
      destructive: inspection.destructive,
      violation: "read-only",
      reason: readOnlyRefusal(sql, inspection.kind),
    };
  }

  const sideEffect = config.readOnly ? readSideEffect(sql) : undefined;
  if (sideEffect !== undefined) {
    return {
      allowed: false,
      destructive: false,
      violation: "read-only",
      reason: `read-only mode blocks ${sideEffect}`,
    };
  }

  if (inspection.destructive && !config.allowDestructive) {
    return {
      allowed: false,
      destructive: true,
      violation: "destructive",
      reason:
        "destructive statement blocked (DROP/TRUNCATE/ALTER/RENAME, CREATE OR REPLACE, unscoped " +
        "UPDATE/DELETE, unconditional matched MERGE DELETE, GRANT/REVOKE, or CALL, DO, EXEC, " +
        "IMPORT and other statements whose writes cannot be checked); allow destructive " +
        "statements explicitly to run it",
    };
  }

  return {
    allowed: true,
    destructive: inspection.destructive,
    violation: undefined,
    reason: undefined,
  };
}

/** Throw the matching error when the guard refuses `sql` under `config`. */
export function assertGuardAllows(sql: string, config: GuardConfig): void {
  const decision = evaluateGuard(sql, config);
  if (decision.allowed) {
    return;
  }
  if (decision.violation === "read-only") {
    throw new ReadOnlyViolationError(decision.reason ?? "read-only mode blocks this statement");
  }
  throw new DestructiveStatementError(decision.reason ?? "destructive statement blocked", {
    overridable: decision.violation === "destructive",
  });
}

interface SqlWord {
  readonly word: string;
  readonly start: number;
  readonly end: number;
  /** How many parentheses enclose the word; 0 at the top level. */
  readonly depth: number;
}

/** Upper-cased words, each a run of HANA identifier characters, of already-masked SQL. */
function maskedWords(masked: string): readonly SqlWord[] {
  const words: SqlWord[] = [];
  let depth = 0;
  let index = 0;
  while (index < masked.length) {
    const char = masked.charAt(index);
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
    if (!isIdentifierChar(char)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < masked.length && isIdentifierChar(masked.charAt(end))) {
      end += 1;
    }
    words.push({ word: masked.slice(index, end).toUpperCase(), start: index, end, depth });
    index = end;
  }
  return words;
}

/** Upper-cased words at parenthesis depth 0 of already-masked SQL. */
function topLevelWords(masked: string): readonly SqlWord[] {
  return maskedWords(masked).filter((entry) => entry.depth === 0);
}

function nextNonSpaceChar(masked: string, start: number): string {
  return masked.charAt(skipWhitespace(masked, start));
}

const SET_OPERATORS = new Set(["UNION", "INTERSECT", "EXCEPT", "MINUS"]);
const LOCK_CLAUSE_WORDS = new Set(["UPDATE", "SHARE"]);
const DOCUMENT_CLAUSE_WORDS = new Set(["JSON", "XML"]);

function isTopCap(masked: string, words: readonly SqlWord[], index: number): boolean {
  const entry = words[index];
  if (entry?.word !== "TOP" || words[index - 1]?.word !== "SELECT") {
    return false;
  }
  const next = nextNonSpaceChar(masked, entry.end);
  return next === "?" || /\d/.test(next);
}

/**
 * HANA only accepts `TOP` directly after `SELECT` (`SELECT TOP n [DISTINCT]`),
 * with a number or a `?` parameter. A `LIMIT` or `TOP` inside parentheses caps
 * only that subquery or CTE, and a `TOP` in one branch of a set operation caps
 * only that branch; neither caps the rows this statement returns.
 */
function hasTopLevelRowCap(masked: string, words: readonly SqlWord[]): boolean {
  if (words.some((entry) => entry.word === "LIMIT")) {
    return true;
  }
  if (words.some((entry) => SET_OPERATORS.has(entry.word))) {
    return false;
  }
  return words.some((_entry, index) => isTopCap(masked, words, index));
}

interface TrailingClause {
  readonly start: number;
  /** `FOR JSON`/`FOR XML` fold every row into one document cell. */
  readonly isDocument: boolean;
}

/**
 * HANA requires `LIMIT` before a statement's trailing lock, JSON/XML, and hint
 * clauses (`... LIMIT 5 FOR UPDATE`, `... LIMIT 5 WITH HINT(...)`); appending it
 * after them is a syntax error. Only clauses after the main SELECT count, so a
 * CTE that happens to be named `HINT` is never mistaken for one.
 */
function trailingClause(
  masked: string,
  words: readonly SqlWord[],
  bodyStart: number,
): TrailingClause | undefined {
  for (let index = 0; index < words.length; index += 1) {
    const entry = words[index];
    const next = words[index + 1];
    if (entry === undefined || next === undefined || entry.start < bodyStart) {
      continue;
    }
    if (entry.word === "FOR" && (LOCK_CLAUSE_WORDS.has(next.word) || DOCUMENT_CLAUSE_WORDS.has(next.word))) {
      return { start: entry.start, isDocument: DOCUMENT_CLAUSE_WORDS.has(next.word) };
    }
    if (
      entry.word === "WITH" &&
      (next.word === "HINT" || next.word === "PARAMETERS") &&
      nextNonSpaceChar(masked, next.end) === "("
    ) {
      return { start: entry.start, isDocument: false };
    }
  }
  return undefined;
}

function insertLimitBefore(sql: string, index: number, limit: number): string {
  const before = sql.slice(0, index);
  const separator = before.length === 0 || /\s/.test(before.charAt(before.length - 1)) ? "" : " ";
  return `${before}${separator}LIMIT ${String(limit)} ${sql.slice(index)}`;
}

type AutoLimitPlan =
  | { readonly kind: "none" }
  | { readonly kind: "document" }
  | { readonly kind: "append" }
  | { readonly kind: "insert"; readonly start: number };

/** How the automatic row cap applies to `sql`, independent of the limit value. */
function planAutoLimit(sql: string): AutoLimitPlan {
  if (classifyStatement(sql) !== "select") {
    return { kind: "none" };
  }
  const masked = maskIgnoredSqlText(sql);
  const words = topLevelWords(masked);
  if (hasTopLevelRowCap(masked, words)) {
    return { kind: "none" };
  }
  const bodyStart = firstKeyword(sql) === "WITH" ? (resolveWithStatement(sql)?.index ?? 0) : 0;
  const clause = trailingClause(masked, words, bodyStart);
  if (clause === undefined) {
    return { kind: "append" };
  }
  // A LIMIT would cap the rows inside a FOR JSON/FOR XML document while the
  // result keeps one row, so the cut could never be reported as truncation.
  return clause.isDocument ? { kind: "document" } : { kind: "insert", start: clause.start };
}

/** Whether a SELECT runs without the automatic row cap because it folds its rows into a FOR JSON/FOR XML document. */
export function skipsAutoLimitForDocument(sql: string): boolean {
  return planAutoLimit(sql).kind === "document";
}

/** Add a `LIMIT` to a SELECT whose returned rows have no cap of their own. */
export function applyAutoLimit(sql: string, limit: number | false): AutoLimitResult {
  if (limit === false) {
    return { sql, applied: false };
  }
  const plan = planAutoLimit(sql);
  if (plan.kind === "none" || plan.kind === "document") {
    return { sql, applied: false };
  }
  return {
    sql:
      plan.kind === "append"
        ? appendLimit(sql, limit + 1)
        : insertLimitBefore(sql, plan.start, limit + 1),
    applied: true,
    requestedLimit: limit,
  };
}
