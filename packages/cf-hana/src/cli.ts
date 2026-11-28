// cspell:words NEXTVAL
import { attachSelfUpdate, registerSelfUpdateCommand } from "@saptools/core";
import { Command } from "commander";

import { connect } from "./api.js";
import { ignoreBrokenPipe } from "./cli-broken-pipe.js";
import {
  enrichAndRethrowCountError,
  printColumnsListingHint,
  printEmptyTablesHint,
} from "./cli-catalog-hints.js";
import { persistCompactResult, printCompactionHint } from "./cli-compact-output.js";
import { exitOnUncaughtError } from "./cli-last-resort.js";
import { formatUsageError, integerOption, parseQualifiedName } from "./cli-options.js";
import {
  enrichAndRethrowQueryError,
  renamedColumnsNote,
  rethrowWithPrivilegeHint,
} from "./cli-query-hints.js";
import { registerResultCommands } from "./cli-results.js";
import { assertStatementRunnable } from "./cli-statement-checks.js";
import type { HanaClient } from "./client.js";
import {
  CLI_NAME,
  cliVersion,
  DEFAULT_AUTO_LIMIT,
  DEFAULT_CELL_LIMIT,
  ENV_PREFIX,
  MAX_CELL_LIMIT,
  MAX_RESULT_TTL_MINUTES,
  PACKAGE_NAME,
} from "./config.js";
import { CfHanaError, DestructiveStatementError, errorMessage } from "./errors.js";
import { formatCompactCsv, formatResult, formatTable } from "./format.js";
import { skipsAutoLimitForDocument } from "./safety.js";
import { classifyStatement } from "./statements.js";
import type {
  ConnectOptions,
  DbUserRole,
  HanaClientInfo,
  OutputFormat,
  QueryResult,
  QueryRow,
} from "./types.js";

interface ConnectionCliOptions {
  readonly refresh: boolean;
  readonly role: string;
  readonly binding?: string;
  readonly bindingIndex?: number;
  readonly readOnly: boolean;
  readonly allowDestructive: boolean;
  readonly timeout?: number;
  readonly limit?: number;
  readonly autoLimit: boolean;
  readonly refreshMetadata: boolean;
  readonly tunnel: boolean;
  readonly refreshTunnel: boolean;
}

interface FormattedCliOptions extends ConnectionCliOptions {
  readonly format: string;
}

interface QueryCliOptions extends ConnectionCliOptions {
  readonly param?: readonly string[];
  readonly save: boolean;
  readonly autoSave: boolean;
  readonly format?: string;
  readonly cellLimit?: number;
  readonly resultTtlMinutes?: number;
}

/** The longest delay a Node.js timer supports; a larger one fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** The row cap fetches one row more than `--limit` to tell a capped result from an exact one. */
const MAX_AUTO_LIMIT = Number.MAX_SAFE_INTEGER - 1;

function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

function printResolvedTarget(info: HanaClientInfo): void {
  if (info.selectorSource !== "ambient") {
    process.stderr.write(`${CLI_NAME}: target ${info.selector} (explicit selector)\n`);
    return;
  }
  if (info.regionConfirmed === false) {
    process.stderr.write(
      `${CLI_NAME}: target ${info.selector} (resolved from ambient 'cf target'; ` +
        "region could not be mapped, so pin with a known region/org/space/app selector)\n",
    );
    return;
  }
  const pinHint = info.selectorCanBePinned === false
    ? "the resolved region is not accepted as an explicit selector"
    : `pass ${info.selector} to pin`;
  process.stderr.write(
    `${CLI_NAME}: target ${info.selector} (resolved from ambient 'cf target'; ${pinHint})\n`,
  );
}

function printTunnelStatus(message: string): void {
  process.stderr.write(`${CLI_NAME}: ${message}\n`);
}

async function connectForCli(selector: string, options: ConnectOptions): Promise<HanaClient> {
  const client = await connect(selector, { ...options, onTunnelStatus: printTunnelStatus });
  printResolvedTarget(client.info);
  return client;
}

function fail(error: unknown): never {
  process.stderr.write(`${CLI_NAME}: ${errorMessage(error)}\n`);
  // Only where the flag would help: it never runs two statements or an unclosed parenthesis.
  if (error instanceof DestructiveStatementError && error.overridable) {
    process.stderr.write(
      `${CLI_NAME}: on the command line that is --allow-destructive; ` +
        "use it only when this exact statement is intended\n",
    );
  }
  process.exit(1);
}

function assertPositiveOption(name: string, value: number | undefined): void {
  if (value !== undefined && value <= 0) {
    throw new CfHanaError("CONFIG", `${name} must be a positive integer`);
  }
}

function assertNonNegativeOption(name: string, value: number | undefined): void {
  if (value !== undefined && value < 0) {
    throw new CfHanaError("CONFIG", `${name} must be a non-negative integer`);
  }
}

function collectParam(value: string, previous: readonly string[]): readonly string[] {
  return [...previous, value];
}

function parseRole(role: string): DbUserRole {
  if (role === "runtime" || role === "hdi") {
    return role;
  }
  throw new CfHanaError("CONFIG", `Invalid --role "${role}" (expected runtime or hdi)`);
}

function parseFormat(format: string): OutputFormat {
  if (
    format === "table" ||
    format === "json" ||
    format === "json-compact" ||
    format === "csv"
  ) {
    return format;
  }
  throw new CfHanaError(
    "CONFIG",
    `Invalid --format "${format}" (expected table, json, json-compact, or csv)`,
  );
}

function toConnectOptions(opts: ConnectionCliOptions): ConnectOptions {
  assertPositiveOption("--limit", opts.limit);
  if (opts.limit !== undefined && opts.limit > MAX_AUTO_LIMIT) {
    throw new CfHanaError("CONFIG", `--limit must be at most ${String(MAX_AUTO_LIMIT)}`);
  }
  assertPositiveOption("--timeout", opts.timeout);
  if (opts.timeout !== undefined && opts.timeout > MAX_TIMEOUT_MS) {
    throw new CfHanaError(
      "CONFIG",
      `--timeout must be at most ${String(MAX_TIMEOUT_MS)} ms (about 24 days)`,
    );
  }
  assertNonNegativeOption("--binding-index", opts.bindingIndex);
  if (opts.binding?.trim() === "") {
    throw new CfHanaError("CONFIG", "--binding needs a binding name");
  }

  return {
    refresh: opts.refresh,
    role: parseRole(opts.role),
    readOnly: opts.readOnly,
    allowDestructive: opts.allowDestructive,
    autoLimit: opts.autoLimit ? (opts.limit ?? DEFAULT_AUTO_LIMIT) : false,
    tunnel: opts.tunnel,
    refreshTunnel: opts.refreshTunnel,
    ...(opts.binding === undefined ? {} : { bindingName: opts.binding }),
    ...(opts.bindingIndex === undefined ? {} : { bindingIndex: opts.bindingIndex }),
    ...(opts.timeout === undefined
      ? {}
      : { queryTimeoutMs: opts.timeout, connectTimeoutMs: opts.timeout }),
  };
}

function resolveCellLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_CELL_LIMIT;
  assertPositiveOption("--cell-limit", limit);
  if (limit > MAX_CELL_LIMIT) {
    throw new CfHanaError("CONFIG", `--cell-limit must be at most ${String(MAX_CELL_LIMIT)}`);
  }
  return limit;
}

function assertQueryOptionValues(opts: QueryCliOptions): void {
  resolveCellLimit(opts.cellLimit);
  assertPositiveOption("--result-ttl-minutes", opts.resultTtlMinutes);
  if (opts.resultTtlMinutes !== undefined && opts.resultTtlMinutes > MAX_RESULT_TTL_MINUTES) {
    throw new CfHanaError(
      "CONFIG",
      `--result-ttl-minutes must be at most ${String(MAX_RESULT_TTL_MINUTES)} (365 days)`,
    );
  }
}

/** `--save` and `--format` apply to reads only; checked once the statement itself is known to be runnable. */
function assertQueryOptionsFit(sql: string, opts: QueryCliOptions): void {
  const isSelect = classifyStatement(sql) === "select";
  if (opts.save && !isSelect) {
    throw new CfHanaError("CONFIG", "--save is only available for SELECT/WITH statements");
  }
  if (opts.format !== undefined && !isSelect) {
    throw new CfHanaError("CONFIG", "--format is only available for SELECT/WITH statements");
  }
  if (opts.save && opts.format !== undefined) {
    throw new CfHanaError("CONFIG", "--save cannot be combined with --format");
  }
}

async function printSelectResult(
  result: QueryResult,
  info: HanaClientInfo,
  opts: QueryCliOptions,
  cellLimit: number,
  format: OutputFormat | undefined,
): Promise<void> {
  if (format === undefined) {
    const compact = formatCompactCsv(result, cellLimit);
    const save = await persistCompactResult(result, info, opts, {
      truncatedCells: compact.truncatedCells,
      cellLimit,
    });
    print(compact.text);
    if (compact.truncatedCells > 0) {
      printCompactionHint(compact, save, opts.save);
    }
  } else {
    print(formatResult(result, format));
  }
  const renamedNote = renamedColumnsNote(result.columns);
  if (renamedNote !== undefined) {
    process.stderr.write(`${renamedNote}\n`);
  }
  if (result.truncated) {
    process.stderr.write(
      `${CLI_NAME}: row limit of ${String(opts.limit ?? DEFAULT_AUTO_LIMIT)} reached; rerun with ` +
        "a larger --limit, or with --no-auto-limit, for more rows\n",
    );
  }
}

/** The automatic cap never applies to a FOR JSON/FOR XML document; say so, since the default suggests otherwise. */
function printUncappedDocumentNote(sql: string, opts: QueryCliOptions): void {
  if (!opts.autoLimit || !skipsAutoLimitForDocument(sql)) {
    return;
  }
  process.stderr.write(
    `${CLI_NAME}: FOR JSON/FOR XML output is not row-capped; add LIMIT <n> before FOR JSON/FOR XML to bound it\n`,
  );
}

const TABLE_LISTING_COLUMNS = ["SCHEMA", "TABLE", "TYPE"];
/** SCALE comes last so the original columns keep their positions. */
const COLUMN_LISTING_COLUMNS = ["COLUMN", "TYPE", "LENGTH", "NULLABLE", "POSITION", "SCALE"];

/** Catalog listings keep their header even when empty, so an empty listing never reads as a DML count. */
function rowsToResult(rows: readonly QueryRow[], columnNames: readonly string[]): QueryResult {
  return {
    rows,
    columns: columnNames.map((name) => ({ name, typeName: "" })),
    rowCount: rows.length,
    statement: "select",
    truncated: false,
    elapsedMs: 0,
  };
}

function bindingLabel(info: HanaClientInfo): string | undefined {
  if (info.bindingName !== undefined) {
    return info.bindingName;
  }
  return info.bindingIndex === undefined ? undefined : `#${String(info.bindingIndex)}`;
}

/** Every binding of a multi-binding app as `0 name (schema S)`, or by name for older info. */
function availableBindingsLine(info: HanaClientInfo): string | undefined {
  const bindings = info.availableBindings;
  if (bindings !== undefined) {
    return bindings.length > 1
      ? bindings
          .map((item) =>
            `${String(item.index)} ${item.name ?? "unnamed"} (${item.schema === "" ? "no schema" : `schema ${item.schema}`})`,
          )
          .join(", ")
      : undefined;
  }
  const names = info.availableBindingNames ?? [];
  return names.length > 1 ? names.join(", ") : undefined;
}

function formatInfo(info: HanaClientInfo): string {
  const binding = bindingLabel(info);
  const available = availableBindingsLine(info);
  return [
    `selector           ${info.selector}`,
    `app                ${info.appName}`,
    `host               ${info.host}`,
    `schema             ${info.schema}`,
    `role               ${info.role}`,
    `driver             ${info.driver}`,
    `credential source  ${info.credentialSource}`,
    ...(binding === undefined ? [] : [`binding            ${binding}`]),
    ...(available === undefined ? [] : [`bindings           ${available}`]),
  ].join("\n");
}

function withConnectionOptions(command: Command): Command {
  return command
    .option("--refresh", "deprecated compatibility flag; binding discovery is already live", false)
    .option("--role <role>", "HANA user role: runtime or hdi", "runtime")
    .option("--binding <name>", "select a HANA binding by service name")
    .option("--binding-index <n>", "select a HANA binding by index", integerOption("--binding-index"))
    .option(
      "--read-only",
      "run reads only: refuse everything but SELECT/WITH, and reads that lock rows " +
        "(FOR UPDATE, FOR SHARE LOCK), write (SELECT ... INTO), advance a sequence (NEXTVAL) " +
        "or call a procedure ({call ...}), anywhere in the statement",
      false,
    )
    .option(
      "--allow-destructive",
      "run statements the guard blocks as destructive: DROP/TRUNCATE/ALTER/RENAME, CREATE OR " +
        "REPLACE, unscoped UPDATE/DELETE, unconditional MERGE DELETE, GRANT/REVOKE, CALL, DO, " +
        "EXEC, IMPORT, ODBC escapes, and statements without a leading keyword",
      false,
    )
    .option(
      "--timeout <ms>",
      "connect timeout and per-statement timeout in milliseconds (Cloud Foundry lookups and " +
        "the SSH tunnel fallback take extra time)",
      integerOption("--timeout"),
    )
    .option("--limit <n>", "row cap auto-applied to bare SELECT statements", integerOption("--limit"))
    .option("--no-auto-limit", "disable the automatic SELECT row cap")
    .option(
      "--refresh-metadata",
      "bypass the 30-minute table/view/synonym metadata suggestion cache",
      false,
    )
    .option(
      "--tunnel",
      "skip the direct connection attempt and connect via an SSH tunnel immediately",
      false,
    )
    .option(
      "--refresh-tunnel",
      "stop a cached SSH tunnel first, then connect as usual: directly with a fresh-tunnel " +
        "fallback, or through a fresh tunnel at once with --tunnel",
      false,
    );
}

function withFormattedConnectionOptions(command: Command): Command {
  return withConnectionOptions(command).option(
    "--format <format>",
    "output format: table, json, json-compact, or csv",
    "table",
  );
}

async function runQuery(selector: string, sql: string, command: Command): Promise<void> {
  const opts = command.opts<QueryCliOptions>();
  assertQueryOptionValues(opts);
  const cellLimit = resolveCellLimit(opts.cellLimit);
  const format = opts.format === undefined ? void 0 : parseFormat(opts.format);
  const connectOptions = toConnectOptions(opts);
  const params = opts.param ?? [];
  assertStatementRunnable(sql, params, connectOptions);
  assertQueryOptionsFit(sql, opts);
  const client = await connectForCli(selector, connectOptions);
  try {
    let backup: Awaited<ReturnType<HanaClient["backupWriteStatement"]>>;
    try {
      backup = await client.backupWriteStatement(sql, params);
    } catch (error) {
      // The failing SQL is the derived pre-image SELECT, not the user's write.
      process.stderr.write(`${CLI_NAME}: the pre-write backup failed, so the write was not run\n`);
      await enrichAndRethrowQueryError(error, client, sql, opts.refreshMetadata, connectOptions.autoLimit);
    }
    if (backup !== undefined) {
      process.stderr.write(`${CLI_NAME}: backup saved to ${backup.backupPath}\n`);
    }
    const result = await client.query(sql, params).catch(
      async (error: unknown): Promise<QueryResult> =>
        await enrichAndRethrowQueryError(error, client, sql, opts.refreshMetadata, connectOptions.autoLimit),
    );
    if (result.statement === "select") {
      await printSelectResult(result, client.info, opts, cellLimit, format);
      printUncappedDocumentNote(sql, opts);
      return;
    }
    print(formatTable(result));
  } finally {
    await client.close();
  }
}

async function runTables(
  selector: string,
  schema: string | undefined,
  command: Command,
): Promise<void> {
  const opts = command.opts<FormattedCliOptions>();
  const format = parseFormat(opts.format);
  if (schema?.trim() === "") {
    throw new CfHanaError(
      "CONFIG",
      "the schema name is empty; leave it out to use the binding's schema",
    );
  }
  const client = await connectForCli(selector, toConnectOptions(opts));
  try {
    const resolvedSchema = schema ?? client.info.schema;
    const tables = await client.listTables(resolvedSchema).catch((error: unknown): never =>
      rethrowWithPrivilegeHint(error, client, resolvedSchema),
    );
    const rows: readonly QueryRow[] = tables.map((table) => ({
      SCHEMA: table.schema,
      TABLE: table.name,
      TYPE: table.type,
    }));
    print(formatResult(rowsToResult(rows, TABLE_LISTING_COLUMNS), format, "TABLE"));
    if (rows.length === 0) {
      await printEmptyTablesHint(client, resolvedSchema);
    }
  } finally {
    await client.close();
  }
}

async function runColumns(selector: string, target: string, command: Command): Promise<void> {
  const opts = command.opts<FormattedCliOptions>();
  const { schema, table } = parseQualifiedName(target);
  const format = parseFormat(opts.format);
  const client = await connectForCli(selector, toConnectOptions(opts));
  try {
    const listing = await client.describeColumns(schema, table).catch((error: unknown): never =>
      rethrowWithPrivilegeHint(error, client, schema),
    );
    const rows: readonly QueryRow[] = listing.columns.map((column) => ({
      COLUMN: column.name,
      TYPE: column.dataType,
      LENGTH: column.length ?? null,
      NULLABLE: column.nullable,
      POSITION: column.position,
      SCALE: column.scale ?? null,
    }));
    print(formatResult(rowsToResult(rows, COLUMN_LISTING_COLUMNS), format, "COLUMN"));
    await printColumnsListingHint(client, schema, table, listing);
  } finally {
    await client.close();
  }
}

async function runCount(selector: string, target: string, command: Command): Promise<void> {
  const opts = command.opts<ConnectionCliOptions>();
  const { schema, table } = parseQualifiedName(target);
  const client = await connectForCli(selector, toConnectOptions(opts));
  try {
    const total = await client.count({ schema, table }).catch(
      async (error: unknown): Promise<never> =>
        await enrichAndRethrowCountError(error, client, schema, table, opts.refreshMetadata),
    );
    print(String(total));
  } finally {
    await client.close();
  }
}

async function pingTwice(client: HanaClient): Promise<readonly [number, number]> {
  const firstMs = await client.ping();
  return [firstMs, await client.ping()];
}

async function runPing(selector: string, command: Command): Promise<void> {
  const opts = command.opts<ConnectionCliOptions>();
  const client = await connectForCli(selector, toConnectOptions(opts));
  try {
    // The first statement also opens the pooled connection (TLS and HANA
    // authentication); the second one measures a statement on an open
    // connection. The stdout line keeps its shape; the connect time is a note.
    const [firstMs, latencyMs] = await pingTwice(client).catch((error: unknown): never =>
      rethrowWithPrivilegeHint(error, client, client.info.schema),
    );
    print(`OK  ${client.info.host}  schema=${client.info.schema}  ${String(latencyMs)}ms`);
    process.stderr.write(
      `${CLI_NAME}: first statement, including opening the connection: ${String(firstMs)}ms\n`,
    );
  } finally {
    await client.close();
  }
}

async function runInfo(selector: string, command: Command): Promise<void> {
  const opts = command.opts<ConnectionCliOptions>();
  const client = await connectForCli(selector, toConnectOptions(opts));
  try {
    print(formatInfo(client.info));
  } finally {
    await client.close();
  }
}

const QUERY_OUTPUT_HELP = `
Output shapes:
  default SELECT: compact CSV (cells may be shortened to --cell-limit)
  --format json: [{COLUMN: value, ...}] (full values; NULL, '' and 'NULL' stay apart;
                 TIMESTAMP carries milliseconds, the precision the driver reads)
  --format json-compact: [value, ...] for one column; multiple columns use objects
  --format csv: RFC 4180 CSV with full values (NULL is an empty field)
  --format table: aligned table with full values (NULL prints as NULL)
`;
const TABLES_OUTPUT_HELP = `
JSON shapes:
  json: [{SCHEMA,TABLE,TYPE}]
  json-compact: [TABLE, ...]
`;
const COLUMNS_OUTPUT_HELP = `
JSON shapes:
  json: [{COLUMN,TYPE,LENGTH,NULLABLE,POSITION,SCALE}]
  json-compact: [COLUMN, ...]
A synonym lists the columns of the object it stands for, named on stderr.
`;

function registerQueryCommand(program: Command): void {
  const command = program
    .command("query <selector> <sql>")
    .description("run a single SQL statement")
    .option("--param <value>", "bind a SQL parameter (repeatable)", collectParam, [])
    .option("--save", "save exact returned rows for follow-up inspection", false)
    .option(
      "--no-auto-save",
      "do not auto-save exact rows when compact output cuts cells or shows their line breaks as spaces",
    )
    .option("--format <format>", "full-value format: table, json, json-compact, or csv")
    .option("--cell-limit <n>", "maximum visible characters per data cell", integerOption("--cell-limit"))
    .option("--result-ttl-minutes <n>", "minutes before a saved result expires", integerOption("--result-ttl-minutes"))
    .addHelpText("after", QUERY_OUTPUT_HELP);
  withConnectionOptions(command).action(
    async (selector: string, sql: string, _options: unknown, action: Command) => {
      await runQuery(selector, sql, action);
    },
  );
}

function registerCatalogCommands(program: Command): void {
  const tables = program
    .command("tables <selector> [schema]")
    .description("list tables in a schema")
    .addHelpText("after", TABLES_OUTPUT_HELP);
  withFormattedConnectionOptions(tables).action(
    async (selector: string, schema: string | undefined, _options: unknown, action: Command) => {
      await runTables(selector, schema, action);
    },
  );
  const columns = program
    .command("columns <selector> <schema.table>")
    .description("list the columns of a table or view")
    .addHelpText("after", COLUMNS_OUTPUT_HELP);
  withFormattedConnectionOptions(columns).action(
    async (selector: string, target: string, _options: unknown, action: Command) => {
      await runColumns(selector, target, action);
    },
  );
}

function registerConnectionCommands(program: Command): void {
  withConnectionOptions(
    program.command("count <selector> <schema.table>").description("count rows in a table or view"),
  ).action(async (selector: string, target: string, _options: unknown, command: Command) => {
    await runCount(selector, target, command);
  });
  withConnectionOptions(
    program.command("ping <selector>").description("connect and measure statement latency"),
  ).action(async (selector: string, _options: unknown, command: Command) => {
    await runPing(selector, command);
  });
  withConnectionOptions(
    program.command("info <selector>").description("print the resolved connection metadata"),
  ).action(async (selector: string, _options: unknown, command: Command) => {
    await runInfo(selector, command);
  });
}

function buildProgram(): Command {
  // Every command first checks npm (at most once an hour) and re-runs itself on a newer release; see `@saptools/core`.
  const version = cliVersion();
  const selfUpdate = { packageName: PACKAGE_NAME, currentVersion: version, binName: CLI_NAME, envPrefix: ENV_PREFIX };
  const program = new Command();
  program
    .name(CLI_NAME)
    .description("Run SQL against SAP HANA Cloud databases bound to a Cloud Foundry app")
    .version(version)
    .configureOutput({
      outputError: (text, write) => {
        write(formatUsageError(text));
      },
    });
  attachSelfUpdate(program, selfUpdate);
  registerQueryCommand(program);
  registerCatalogCommands(program);
  registerConnectionCommands(program);
  registerResultCommands(program);
  registerSelfUpdateCommand(program, selfUpdate);
  return program;
}

ignoreBrokenPipe();
exitOnUncaughtError();
try {
  await buildProgram().parseAsync(process.argv);
} catch (error) {
  fail(error);
}
