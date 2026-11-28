import { createResultSession } from "@saptools/core";

import { CLI_NAME, saptoolsRootFromEnv } from "../config.js";
import { CfLogSearchError, errorMessage } from "../errors.js";
import type { OutputRow } from "../format.js";
import { escapeControlCharacters, formatResult } from "../format.js";
import type { OutputFormat } from "../types.js";

export function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** Notices and errors quote server responses and log values; a bare carriage return could also overwrite the line. */
function stderrLine(text: string): string {
  return `${CLI_NAME}: ${escapeControlCharacters(text).replace(/\r/g, "\\r")}\n`;
}

export function printNotice(text: string): void {
  process.stderr.write(stderrLine(text));
}

export function fail(message: string): never {
  process.stderr.write(stderrLine(message));
  process.exit(1);
}

interface ErrorEmitter {
  on(event: "error", listener: (error: Error) => void): unknown;
}

function isBrokenPipe(error: Error): boolean {
  return "code" in error && error.code === "EPIPE";
}

/** A reader that stops early (`| head`) closes the pipe: what was wanted has been read, so that is not a crash. */
export function exitQuietlyOnBrokenPipe(stream: ErrorEmitter): void {
  stream.on("error", (error) => {
    if (!isBrokenPipe(error)) {
      throw error;
    }
    // An exit code set earlier (a failed span query, a failed --save) still stands.
    process.exit(process.exitCode ?? 0);
  });
}

export function parseFormat(value: string | undefined, fallback: OutputFormat = "table"): OutputFormat {
  if (value === undefined) {
    return fallback;
  }
  if (value === "table" || value === "json" || value === "json-compact" || value === "csv") {
    return value;
  }
  throw new CfLogSearchError("CONFIG", `Invalid --format "${value}" (expected table, json, json-compact, or csv)`);
}

function parseIntOption(value: string): number {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CfLogSearchError("CONFIG", `Expected an integer but received "${value}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new CfLogSearchError("CONFIG", `Expected a safe integer but received "${value}"`);
  }
  return parsed;
}

export function parseNonNegativeIntOption(value: string): number {
  const parsed = parseIntOption(value);
  if (parsed < 0) {
    throw new CfLogSearchError("CONFIG", `Expected a non-negative integer but received "${value}"`);
  }
  return parsed;
}

export function parsePositiveIntOption(value: string): number {
  const parsed = parseIntOption(value);
  if (parsed <= 0) {
    throw new CfLogSearchError("CONFIG", `Expected a positive integer but received "${value}"`);
  }
  return parsed;
}

/** OpenSearch's default `search.max_buckets` leaves room for this many terms buckets in one answer. */
export const MAX_BUCKETS = 10_000;

/** A `--limit` on how many values an aggregation lists: 0 for as many as one answer holds, never more. */
export function parseBucketLimitOption(value: string): number {
  const limit = parseNonNegativeIntOption(value);
  if (limit > MAX_BUCKETS) {
    throw new CfLogSearchError("CONFIG", `--limit ${String(limit)} is above the ${String(MAX_BUCKETS)} values one breakdown can list`);
  }
  return limit;
}

export function collectRepeatable(value: string, previous: readonly string[]): readonly string[] {
  return [...previous, value];
}

/**
 * Commander keeps only the last of a repeated single-value option, which
 * silently drops a filter or a time bound, so a repeat is rejected instead.
 * Commander passes an option's default as `previous` on its first use, so a
 * wrapped option must not have one.
 */
export function once<T>(flag: string, parse: (value: string) => T, hint = ""): (value: string, previous: T | undefined) => T {
  return (value, previous) => {
    if (previous !== undefined) {
      throw new CfLogSearchError("CONFIG", `${flag} was given more than once — it takes a single value${hint}`);
    }
    return parse(value);
  };
}

export function asGiven(value: string): string {
  return value;
}

export interface EmitRowsOptions {
  readonly command: string;
  readonly rows: readonly OutputRow[];
  readonly format: OutputFormat;
  readonly save: boolean;
  readonly compactColumn?: string;
}

/** A saved result is read back as JSON, which drops an undefined value: kept as null, it shows the same keys JSON output does. */
function withNullForMissing(row: OutputRow): OutputRow {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === undefined ? null : value]));
}

async function saveRowsOrWarn(opts: EmitRowsOptions): Promise<string | undefined> {
  try {
    const root = saptoolsRootFromEnv();
    const session = await createResultSession(
      { cliName: CLI_NAME, command: opts.command, rows: opts.rows.map(withNullForMissing) },
      root === undefined ? {} : { saptoolsRoot: root },
    );
    return session.ref;
  } catch (error) {
    printNotice(`--save failed (${errorMessage(error)}); printing the result instead`);
    process.exitCode = 1;
    return undefined;
  }
}

export async function emitRows(opts: EmitRowsOptions): Promise<void> {
  if (opts.save) {
    const ref = await saveRowsOrWarn(opts);
    if (ref !== undefined) {
      print(`ref=${ref}`);
      return;
    }
  }
  print(formatResult(opts.rows, opts.format, opts.compactColumn));
}
