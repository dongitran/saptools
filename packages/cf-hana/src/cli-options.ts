import { CLI_NAME } from "./config.js";
import { CfHanaError } from "./errors.js";

const COMMANDER_ERROR_PREFIX = /^error: /;
const UNKNOWN_OPTION = /^error: unknown option '([\s\S]*)'/;

/**
 * Commander's usage errors with the prefix every other cf-hana error has. SQL
 * that starts with a `--` comment reaches commander as an "option" holding
 * whitespace, which no real option does, so that case also gets the fix.
 */
export function formatUsageError(text: string): string {
  const unknownOption = UNKNOWN_OPTION.exec(text)?.[1];
  const hint =
    unknownOption !== undefined && /\s/.test(unknownOption)
      ? `${CLI_NAME}: an argument that starts with "-", such as SQL that begins with a -- comment, ` +
        'must come after a "--" separator, with every option before it, for example: ' +
        `${CLI_NAME} query <selector> [options] -- "<sql>"\n`
      : "";
  return `${text.replace(COMMANDER_ERROR_PREFIX, `${CLI_NAME}: `)}${hint}`;
}

/**
 * A value as it can be pasted into a POSIX shell command line: unchanged when
 * it is plain, single-quoted when a shell would split or expand it.
 */
export function shellArgument(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** A `"..."` SQL-quoted identifier at `start` (`""` stands for one quote), or `undefined`. */
function readQuotedPart(value: string, start: number): { readonly text: string; readonly end: number } | undefined {
  let text = "";
  let index = start + 1;
  while (index < value.length) {
    const char = value.charAt(index);
    if (char !== '"') {
      text += char;
      index += 1;
      continue;
    }
    if (value.charAt(index + 1) !== '"') {
      return { text, end: index + 1 };
    }
    text += '"';
    index += 2;
  }
  return undefined;
}

/**
 * `schema.table` as the catalog stores the names: plain parts are taken as
 * written (split at the first dot), SQL-quoted parts (`"MY.SCHEMA"."T"`) may
 * hold dots and quotes.
 */
export function parseQualifiedName(value: string): { readonly schema: string; readonly table: string } {
  const invalid = new CfHanaError("CONFIG", `Expected schema.table but received "${value}"`);
  let schema: string;
  let tableStart: number;
  if (value.startsWith('"')) {
    const quoted = readQuotedPart(value, 0);
    if (quoted?.end === undefined || value.charAt(quoted.end) !== ".") {
      throw invalid;
    }
    schema = quoted.text;
    tableStart = quoted.end + 1;
  } else {
    const dot = value.indexOf(".");
    if (dot <= 0) {
      throw invalid;
    }
    schema = value.slice(0, dot);
    tableStart = dot + 1;
  }
  const quotedTable = value.charAt(tableStart) === '"' ? readQuotedPart(value, tableStart) : undefined;
  if (value.charAt(tableStart) === '"' && quotedTable?.end !== value.length) {
    throw invalid;
  }
  const table = quotedTable?.text ?? value.slice(tableStart);
  if (tableStart >= value.length) {
    throw invalid;
  }
  if (schema.trim() === "") {
    throw new CfHanaError("CONFIG", `the schema name in "${value}" is empty`);
  }
  if (table.trim() === "") {
    throw new CfHanaError("CONFIG", `the table name in "${value}" is empty`);
  }
  return { schema, table };
}

/** A commander parser for an integer option that names the option in its errors. */
export function integerOption(name: string): (value: string) => number {
  return (value) => {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new CfHanaError("CONFIG", `${name} must be an integer; received "${value}"`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw new CfHanaError("CONFIG", `${name} must be a safe integer; received "${value}"`);
    }
    return parsed;
  };
}
