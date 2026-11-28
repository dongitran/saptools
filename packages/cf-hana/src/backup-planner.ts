import {
  endsInsideLineComment,
  findToken,
  findTopLevelChar,
  findTopLevelKeyword,
  hasBalancedParens,
  isKeywordAt,
  normalizeIdentifier,
  readCteNames,
  readIdentifierPart,
  readQualifiedTarget,
  skipTrivia,
  topLevelTokens,
} from "./backup-sql-parser.js";
import type { ParsedTarget, TopLevelToken } from "./backup-sql-parser.js";
import { BackupRequiredError, QueryError } from "./errors.js";
import {
  assertParamArity,
  countPlaceholders,
  firstKeyword,
  hasMultipleStatements,
  multiStatementReason,
  resolveWithStatement,
  splitTopLevelStatements,
} from "./statements.js";
import type { SqlParam } from "./types.js";

export type WriteBackupOperation = "update" | "upsert" | "replace" | "merge" | "delete";

export interface WriteBackupPlan {
  readonly operation: WriteBackupOperation;
  readonly statementSql: string;
  readonly selectSql: string;
  readonly selectParams: readonly SqlParam[];
}

/** SQL text taken from the write, with the values of the placeholders it holds, in order. */
interface SqlPiece {
  readonly sql: string;
  readonly params: readonly SqlParam[];
}

/** Text written here (no placeholders), or a piece taken from the write. */
type SqlValue = string | SqlPiece;

interface PreImage {
  readonly operation: WriteBackupOperation;
  /** The table the write changes, when it could be read as a table name. */
  readonly target: ParsedTarget | undefined;
  readonly select: SqlPiece;
}

interface ParsedMerge {
  readonly tokens: readonly TopLevelToken[];
  readonly using: TopLevelToken;
  readonly target: ParsedTarget;
  readonly matchedIndexes: readonly number[];
  readonly targetClause: SqlPiece;
  readonly sourceClause: SqlPiece;
  readonly onCondition: SqlPiece;
}

interface MatchedActionTokens {
  readonly thenToken: TopLevelToken;
  readonly conditionToken: TopLevelToken | undefined;
}

type WriteKeyword = "UPDATE" | "UPSERT" | "REPLACE" | "MERGE" | "DELETE";

const WRITE_KEYWORDS = new Set<string>([
  "UPDATE",
  "UPSERT",
  "REPLACE",
  "MERGE",
  "DELETE",
]);
const MERGE_MODIFY_ACTIONS = new Set<string>(["UPDATE", "DELETE"]);

function trimStatementSql(sql: string): string {
  const trimmed = sql.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charAt(end - 1) === ";") {
    end -= 1;
  }
  return trimmed.slice(0, end).trim();
}

function paramsInRange(
  sql: string,
  params: readonly SqlParam[],
  start: number,
  end: number,
): readonly SqlParam[] {
  const offset = countPlaceholders(sql.slice(0, start));
  const length = countPlaceholders(sql.slice(start, end));
  return params.slice(offset, offset + length);
}

/** The trimmed text of `sql` from `start` to `end`, with the values of its placeholders. */
function cutPiece(
  sql: string,
  params: readonly SqlParam[],
  start: number,
  end: number,
): SqlPiece {
  const text = sql.slice(start, end).trim();
  return {
    // Trimming drops the line break that ended a trailing `--` comment; the
    // comment would then run on over whatever the backup SELECT puts next.
    sql: endsInsideLineComment(text) ? `${text}\n` : text,
    params: paramsInRange(sql, params, start, end),
  };
}

/** Join written text and pieces in order, so each piece's values follow its placeholders. */
function composeSql(strings: TemplateStringsArray, ...values: readonly SqlValue[]): SqlPiece {
  let sql = strings[0] ?? "";
  for (const [index, value] of values.entries()) {
    const text = typeof value === "string" ? value : value.sql;
    const next = strings[index + 1] ?? "";
    sql += text + (text.endsWith("\n") ? next.replace(/^ /, "") : next);
  }
  const params = values.flatMap((value) => (typeof value === "string" ? [] : value.params));
  return { sql, params };
}

function wherePiece(
  sql: string,
  params: readonly SqlParam[],
  whereIndex: number | undefined,
): SqlPiece | undefined {
  return whereIndex === undefined
    ? undefined
    : cutPiece(sql, params, whereIndex + "WHERE".length, sql.length);
}

/** Nothing but blanks and comments: no SQL for HANA to run. */
function isBlankSql(sql: string): boolean {
  return skipTrivia(sql, 0, sql.length) >= sql.length;
}

function scopedPreImage(
  operation: WriteBackupOperation,
  targetSql: SqlValue,
  where: SqlPiece | undefined,
  target: ParsedTarget | undefined,
): PreImage {
  if (isBlankSql(typeof targetSql === "string" ? targetSql : targetSql.sql)) {
    throw new QueryError(`${operation.toUpperCase()} backup requires a target table`);
  }
  if (where === undefined) {
    return { operation, target, select: composeSql`SELECT * FROM ${targetSql}` };
  }
  if (isBlankSql(where.sql)) {
    throw new QueryError(`${operation.toUpperCase()} backup requires a non-empty WHERE clause`);
  }
  return { operation, target, select: composeSql`SELECT * FROM ${targetSql} WHERE ${where}` };
}

function wholeTargetPreImage(operation: WriteBackupOperation, target: ParsedTarget): PreImage {
  return scopedPreImage(operation, target.sql, undefined, target);
}

/** A top-level FROM between SET and WHERE: `UPDATE <target> SET ... FROM <tables> [WHERE ...]`. */
function hasUpdateFromClause(
  sql: string,
  setIndex: number,
  whereIndex: number | undefined,
): boolean {
  const fromIndex = findTopLevelKeyword(sql, "FROM", setIndex + "SET".length);
  return fromIndex !== undefined && (whereIndex === undefined || fromIndex < whereIndex);
}

function buildUpdatePreImage(sql: string, params: readonly SqlParam[]): PreImage {
  const updateIndex = findTopLevelKeyword(sql, "UPDATE");
  const setIndex =
    updateIndex === undefined
      ? undefined
      : findTopLevelKeyword(sql, "SET", updateIndex + "UPDATE".length);
  if (updateIndex === undefined || setIndex === undefined) {
    throw new QueryError("UPDATE backup requires UPDATE <target> SET syntax");
  }

  const targetStart = updateIndex + "UPDATE".length;
  const targetSql = cutPiece(sql, params, targetStart, setIndex);
  const target = readQualifiedTarget(sql, targetStart, setIndex);
  const whereIndex = findTopLevelKeyword(sql, "WHERE", setIndex + "SET".length);
  // With a FROM clause the WHERE can name tables only that clause brings in,
  // so it cannot scope a SELECT of the target alone: copy the whole target.
  if (hasUpdateFromClause(sql, setIndex, whereIndex)) {
    return scopedPreImage("update", targetSql, undefined, target);
  }
  return scopedPreImage("update", targetSql, wherePiece(sql, params, whereIndex), target);
}

function readUpsertTarget(sql: string, keyword: "UPSERT" | "REPLACE"): ParsedTarget {
  const keywordIndex = findTopLevelKeyword(sql, keyword);
  const target =
    keywordIndex === undefined
      ? undefined
      : readQualifiedTarget(sql, keywordIndex + keyword.length, sql.length);
  if (target === undefined) {
    throw new BackupRequiredError(
      `${keyword} write refused: cannot derive a trustworthy backup target`,
    );
  }
  // HANA documents `UPSERT <table>` and `REPLACE <table>`; whether it also
  // reads an INTO there is not established, so INTO is not taken for a table.
  if (/^into$/i.test(target.parts[0] ?? "")) {
    throw new BackupRequiredError(
      `${keyword} INTO write refused: write ${keyword} <table> ... without INTO, ` +
        "so cf-hana can tell which table to back up",
    );
  }
  return target;
}

function buildUpsertPreImage(
  sql: string,
  params: readonly SqlParam[],
  keyword: "UPSERT" | "REPLACE",
): PreImage {
  const operation = keyword === "UPSERT" ? "upsert" : "replace";
  const target = readUpsertTarget(sql, keyword);
  const valuesIndex = findTopLevelKeyword(sql, "VALUES", target.end);
  if (valuesIndex === undefined) {
    const selectIndex = findTopLevelKeyword(sql, "SELECT", target.end);
    const withIndex = findTopLevelKeyword(sql, "WITH", target.end);
    if (selectIndex === undefined && withIndex === undefined) {
      throw new BackupRequiredError(
        `${keyword} write refused: expected VALUES, WITH PRIMARY KEY, or a subquery`,
      );
    }
    return wholeTargetPreImage(operation, target);
  }

  const whereIndex = findTopLevelKeyword(sql, "WHERE", valuesIndex + "VALUES".length);
  return scopedPreImage(operation, target.sql, wherePiece(sql, params, whereIndex), target);
}

function isMergeClauseStart(tokens: readonly TopLevelToken[], index: number): boolean {
  if (tokens[index]?.keyword !== "WHEN") {
    return false;
  }
  return (
    tokens[index + 1]?.keyword === "MATCHED" ||
    (tokens[index + 1]?.keyword === "NOT" && tokens[index + 2]?.keyword === "MATCHED")
  );
}

function mergeClauseIndexes(
  tokens: readonly TopLevelToken[],
  start: number,
): readonly number[] {
  const indexes: number[] = [];
  for (let index = start; index < tokens.length; index += 1) {
    if (isMergeClauseStart(tokens, index)) {
      indexes.push(index);
    }
  }
  return indexes;
}

/** Past a `PARTITION (...)` restriction at `cursor`, or `cursor` itself when there is none. */
function skipPartitionRestriction(sql: string, cursor: number, end: number): number | undefined {
  if (!isKeywordAt(sql, cursor, "PARTITION")) {
    return cursor;
  }
  const open = skipTrivia(sql, cursor + "PARTITION".length, end);
  const close = sql[open] === "(" ? findTopLevelChar(sql, ")", open + 1, end) : undefined;
  return close === undefined ? undefined : skipTrivia(sql, close + 1, end);
}

/** The name the MERGE target goes by: its alias, or its own last name part. */
function mergeTargetReference(
  sql: string,
  target: ParsedTarget,
  usingStart: number,
): string | undefined {
  const afterPartition = skipPartitionRestriction(
    sql,
    skipTrivia(sql, target.end, usingStart),
    usingStart,
  );
  if (afterPartition === undefined) {
    return undefined;
  }
  if (afterPartition === usingStart) {
    return target.reference;
  }
  const aliasStart = isKeywordAt(sql, afterPartition, "AS")
    ? afterPartition + "AS".length
    : afterPartition;
  const alias = readIdentifierPart(sql, aliasStart, usingStart);
  if (alias === undefined || skipTrivia(sql, alias.end, usingStart) !== usingStart) {
    return undefined;
  }
  return alias.sql;
}

function readRequiredMergeToken(
  tokens: readonly TopLevelToken[],
  keyword: string,
  start: number,
): { readonly index: number; readonly token: TopLevelToken } {
  const index = findToken(tokens, keyword, start);
  const token = index === undefined ? undefined : tokens[index];
  if (index === undefined || token === undefined) {
    throw new BackupRequiredError(
      "MERGE write refused: cannot derive a trustworthy backup target",
    );
  }
  return { index, token };
}

function parseMerge(sql: string, params: readonly SqlParam[]): ParsedMerge {
  const tokens = topLevelTokens(sql);
  const into = readRequiredMergeToken(tokens, "INTO", 1);
  const using = readRequiredMergeToken(tokens, "USING", into.index + 1);
  const on = readRequiredMergeToken(tokens, "ON", using.index + 1);
  const target = readQualifiedTarget(sql, into.token.end, using.token.start);
  if (target === undefined) {
    throw new BackupRequiredError(
      "MERGE write refused: cannot derive a trustworthy backup target",
    );
  }
  const clauseIndexes = mergeClauseIndexes(tokens, on.index + 1);
  const firstClause = tokens[clauseIndexes[0] ?? tokens.length];
  if (firstClause === undefined) {
    throw new BackupRequiredError("MERGE write refused: no supported WHEN clause was found");
  }
  return {
    tokens,
    using: using.token,
    target,
    matchedIndexes: clauseIndexes.filter((index) => tokens[index + 1]?.keyword === "MATCHED"),
    targetClause: cutPiece(sql, params, into.token.end, using.token.start),
    sourceClause: cutPiece(sql, params, using.token.end, on.token.start),
    onCondition: cutPiece(sql, params, on.token.end, firstClause.start),
  };
}

function readMatchedActionTokens(
  tokens: readonly TopLevelToken[],
  matchedIndex: number,
): MatchedActionTokens | undefined {
  const thenIndex = findToken(tokens, "THEN", matchedIndex + 2);
  const thenToken = thenIndex === undefined ? undefined : tokens[thenIndex];
  const actionToken = thenIndex === undefined ? undefined : tokens[thenIndex + 1];
  if (thenToken === undefined || actionToken === undefined) {
    return undefined;
  }
  if (!MERGE_MODIFY_ACTIONS.has(actionToken.keyword)) {
    return undefined;
  }
  return { thenToken, conditionToken: tokens[matchedIndex + 2] };
}

/** The matched clause's `AND` condition (empty without one), or `undefined` when it is unclear. */
function parseMatchedCondition(
  sql: string,
  params: readonly SqlParam[],
  tokens: readonly TopLevelToken[],
  matchedIndex: number,
): SqlPiece | undefined {
  const action = readMatchedActionTokens(tokens, matchedIndex);
  if (action?.conditionToken === undefined) {
    return undefined;
  }
  if (action.conditionToken.keyword === "THEN") {
    return { sql: "", params: [] };
  }
  if (action.conditionToken.keyword !== "AND") {
    return undefined;
  }
  return cutPiece(sql, params, action.conditionToken.end, action.thenToken.start);
}

function buildExactMergeSelect(
  sql: string,
  params: readonly SqlParam[],
  merge: ParsedMerge,
  matchedIndex: number,
): SqlPiece | undefined {
  const reference = mergeTargetReference(sql, merge.target, merge.using.start);
  const matchedCondition = parseMatchedCondition(sql, params, merge.tokens, matchedIndex);
  if (reference === undefined || matchedCondition === undefined) {
    return undefined;
  }
  const condition =
    matchedCondition.sql.length === 0 ? "" : composeSql` AND (${matchedCondition})`;
  const matched = composeSql`EXISTS (SELECT 1 FROM ${merge.sourceClause} WHERE (${merge.onCondition})${condition})`;
  return composeSql`SELECT ${reference}.* FROM ${merge.targetClause} WHERE ${matched}`;
}

function buildMergePreImage(sql: string, params: readonly SqlParam[]): PreImage | undefined {
  const merge = parseMerge(sql, params);
  const matchedIndex = merge.matchedIndexes[0];
  if (matchedIndex === undefined) {
    return undefined;
  }
  const exactSelect =
    merge.matchedIndexes.length > 1 ||
    isBlankSql(merge.sourceClause.sql) ||
    isBlankSql(merge.onCondition.sql)
      ? undefined
      : buildExactMergeSelect(sql, params, merge, matchedIndex);
  return exactSelect === undefined
    ? wholeTargetPreImage("merge", merge.target)
    : { operation: "merge", target: merge.target, select: exactSelect };
}

function buildMergeWritePreImage(
  sql: string,
  params: readonly SqlParam[],
): PreImage | undefined {
  const secondKeyword = topLevelTokens(sql)[1]?.keyword;
  if (secondKeyword === "DELTA") {
    return undefined;
  }
  if (secondKeyword !== "INTO") {
    throw new BackupRequiredError("MERGE write refused: expected MERGE INTO syntax");
  }
  return buildMergePreImage(sql, params);
}

function buildDeletePreImage(sql: string, params: readonly SqlParam[]): PreImage {
  const deleteIndex = findTopLevelKeyword(sql, "DELETE");
  const fromIndex =
    deleteIndex === undefined
      ? undefined
      : findTopLevelKeyword(sql, "FROM", deleteIndex + "DELETE".length);
  if (deleteIndex === undefined || fromIndex === undefined) {
    throw new QueryError("DELETE backup requires DELETE FROM <target> syntax");
  }

  const targetStart = fromIndex + "FROM".length;
  const whereIndex = findTopLevelKeyword(sql, "WHERE", targetStart);
  const targetEnd = whereIndex ?? sql.length;
  return scopedPreImage(
    "delete",
    cutPiece(sql, params, targetStart, targetEnd),
    wherePiece(sql, params, whereIndex),
    readQualifiedTarget(sql, targetStart, targetEnd),
  );
}

function isWriteKeyword(keyword: string): keyword is WriteKeyword {
  return WRITE_KEYWORDS.has(keyword);
}

function dispatchPreImage(
  keyword: WriteKeyword,
  sql: string,
  params: readonly SqlParam[],
): PreImage | undefined {
  switch (keyword) {
    case "UPDATE":
      return buildUpdatePreImage(sql, params);
    case "UPSERT":
    case "REPLACE":
      return buildUpsertPreImage(sql, params, keyword);
    case "MERGE":
      return buildMergeWritePreImage(sql, params);
    case "DELETE":
      return buildDeletePreImage(sql, params);
  }
}

/**
 * The backup SELECT starts with the write's CTE list, so a CTE named like
 * the target table would be read in its place. A schema-qualified target
 * names a table, never a CTE.
 */
function assertNoCteHidesTarget(
  sql: string,
  statementStart: number,
  target: ParsedTarget | undefined,
): void {
  const withEnd = skipTrivia(sql, 0, statementStart) + "WITH".length;
  const names = readCteNames(sql, withEnd, statementStart);
  if (names === undefined || target === undefined) {
    throw new BackupRequiredError(
      "WITH write refused: cannot check the CTE names against the write's target table",
    );
  }
  if (target.parts.length > 1) {
    return;
  }
  const targetName = normalizeIdentifier(target.reference);
  const hiding = names.find((name) => normalizeIdentifier(name) === targetName);
  if (hiding !== undefined) {
    throw new BackupRequiredError(
      `WITH write refused: the CTE ${hiding} has the same name as the target table, so the ` +
        "backup SELECT would read the CTE instead of the table; rename the CTE",
    );
  }
}

/**
 * The backup SELECT runs before the write, after cf-hana has connected: one
 * HANA cannot run would fail the write there, with an error about SQL the
 * user never wrote. Refuse it offline instead.
 */
export function assertRunnableBackupSelect(
  operation: WriteBackupOperation,
  selectSql: string,
  selectParams: readonly SqlParam[],
): void {
  const keyword = operation.toUpperCase();
  if (!hasBalancedParens(selectSql)) {
    throw new BackupRequiredError(
      `${keyword} write refused: the backup SELECT derived from it has unbalanced parentheses, ` +
        "so it could not run; check the statement's parentheses",
    );
  }
  const placeholders = countPlaceholders(selectSql);
  if (placeholders !== selectParams.length) {
    throw new BackupRequiredError(
      `${keyword} write refused: the backup SELECT derived from it has ` +
        `${String(placeholders)} placeholder(s) but ${String(selectParams.length)} parameter value(s)`,
    );
  }
}

export function buildWriteBackupPlan(
  sql: string,
  params: readonly SqlParam[] = [],
): WriteBackupPlan | undefined {
  const trimmed = trimStatementSql(sql);
  // Checked before anything else in this function - including the
  // WITH-resolution check right below, and every per-keyword builder's own
  // keyword search/param-arity logic - because backupWriteStatement() calls
  // this for *every* CLI statement before the main safety guard ever runs.
  // Without this, a genuine second statement smuggled after a properly
  // scoped write would still have its WHERE clause (and everything past it,
  // including the smuggled content) folded straight into the derived
  // backup SELECT by the builders below.
  if (hasMultipleStatements(trimmed)) {
    throw new BackupRequiredError(multiStatementReason(trimmed));
  }
  // Once that check passed, nothing but comments and blanks follows a
  // top-level ';'; leaving them out keeps the backup SELECT one statement.
  // Leading separators leave blank segments first, and a write behind them
  // must be backed up like its bare form rather than run with no plan.
  const segments = splitTopLevelStatements(trimmed);
  const code = (segments.find((segment) => firstKeyword(segment) !== "") ?? segments[0] ?? trimmed).trim();
  const leading = firstKeyword(code);
  // A WITH-prefixed write's real keyword sits after its CTE definitions; the
  // per-keyword builders below locate their target/WHERE/VALUES relative to
  // wherever that keyword starts, not to index 0 of the original string, so
  // the CTE prefix must be sliced off before dispatching (this also keeps
  // buildMergeWritePreImage's absolute token-position check correct - it
  // would otherwise inspect the CTE name instead of MERGE's own INTO/DELTA).
  const withResolved = leading === "WITH" ? resolveWithStatement(code) : undefined;
  if (leading === "WITH" && withResolved === undefined) {
    // The CTE-list itself failed to parse, so the real trailing statement's
    // shape - write or otherwise - cannot be determined at all. Refuse
    // outright rather than silently skipping the backup, mirroring this
    // file's own precedent (e.g. buildMergeWritePreImage) of failing
    // closed when a statement's shape can't be confidently derived.
    throw new BackupRequiredError(
      "WITH write refused: cannot determine the statement's real trailing keyword",
    );
  }
  const keyword = withResolved?.keyword ?? leading;
  if (!isWriteKeyword(keyword)) {
    return undefined;
  }
  // Checked on the whole statement, so a mismatch reports the count the
  // user wrote, WITH-clause placeholders included.
  assertParamArity(trimmed, params);
  const statementStart = withResolved?.index ?? 0;
  // The write's WHERE (or MERGE source) can read its CTEs, so the backup
  // SELECT keeps the same CTE list in front, with the values of its
  // placeholders first.
  const cteList = statementStart === 0 ? undefined : cutPiece(code, params, 0, statementStart);
  const preImage = dispatchPreImage(
    keyword,
    code.slice(statementStart),
    params.slice(cteList?.params.length ?? 0),
  );
  if (preImage === undefined) {
    return undefined;
  }
  if (cteList !== undefined) {
    assertNoCteHidesTarget(code, statementStart, preImage.target);
  }
  const select = cteList === undefined ? preImage.select : composeSql`${cteList} ${preImage.select}`;
  assertRunnableBackupSelect(preImage.operation, select.sql, select.params);
  // The audit-trail statementSql records what actually ran, CTE included.
  return {
    operation: preImage.operation,
    statementSql: trimmed,
    selectSql: select.sql,
    selectParams: select.params,
  };
}
