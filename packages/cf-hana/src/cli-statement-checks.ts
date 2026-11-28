import { buildWriteBackupPlan } from "./backup.js";
import { BackupRequiredError, CfHanaError } from "./errors.js";
import { assertGuardAllows, inspectStatement } from "./safety.js";
import { skipWhitespaceAndComments } from "./sql-scan.js";
import { assertParamArity } from "./statements.js";
import type { ConnectOptions } from "./types.js";

/** Nothing but whitespace, comments and `;` separators: no statement to run. */
function isBlankStatement(sql: string): boolean {
  let index = skipWhitespaceAndComments(sql, 0);
  while (sql.charAt(index) === ";") {
    index = skipWhitespaceAndComments(sql, index + 1);
  }
  return index >= sql.length;
}

/**
 * The guard refuses a statement it cannot classify (an unresolvable WITH,
 * for one) with a generic reason; the write-backup planner can say what is
 * actually wrong with it, so its refusal is the one reported.
 */
function throwUnclassifiedStatementRefusal(sql: string, params: readonly string[]): void {
  if (inspectStatement(sql).kind !== "unknown") {
    return;
  }
  try {
    buildWriteBackupPlan(sql, params);
  } catch (error) {
    if (error instanceof BackupRequiredError) {
      throw error;
    }
  }
}

/**
 * Refuse a statement the safety guard, the parameter count, or the
 * write-backup planner would reject, before any Cloud Foundry lookup or
 * database session. The guard goes first: under --read-only a write is
 * refused as a write whatever its parameters, rather than after the user
 * has fixed a parameter count for a statement that can never run. The
 * client repeats every check, so this only moves the failure earlier.
 */
export function assertStatementRunnable(
  sql: string,
  params: readonly string[],
  options: ConnectOptions,
): void {
  if (isBlankStatement(sql)) {
    throw new CfHanaError("CONFIG", "the SQL statement is empty");
  }
  try {
    assertGuardAllows(sql, {
      readOnly: options.readOnly ?? false,
      allowDestructive: options.allowDestructive ?? false,
    });
  } catch (error) {
    // Under --read-only the guard's reason is the whole answer: the statement
    // cannot run in this mode, whatever the planner would say about it.
    if (options.readOnly !== true) {
      throwUnclassifiedStatementRefusal(sql, params);
    }
    throw error;
  }
  assertParamArity(sql, params);
  buildWriteBackupPlan(sql, params);
}
