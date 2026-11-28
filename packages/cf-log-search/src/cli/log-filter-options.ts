import type { Command } from "commander";

import { CfLogSearchError } from "../errors.js";
import type { LogSearchFilters } from "../query-builder.js";

import type { LogFilterOpts } from "./commandTypes.js";
import { collectRepeatable } from "./output.js";

const WORD_CHARACTER = /[\p{L}\p{Nd}\p{Extended_Pictographic}]/u;
/** A standalone upper-case AND/OR/NOT, `&&`/`||`, or a `+`/`-`/`!` in front of a word — so `ORDER`, a negative number and `re-try` pass. */
const OPERATOR_SYNTAX = /(?:^|\s)(?:AND|OR|NOT|&&|\|\|)(?=\s|$)|(?:^|\s)[-+!]\p{L}/u;
/** A single `*` at a word's start or end — so a masked card number, a product such as `a*b`, or `**WARN**` pass. */
const WILDCARD = /(?:^|\s)\*[\p{L}\p{Nd}]|[\p{L}\p{Nd}]\*(?=\s|$)/u;

function parseStatusOption(value: string): number {
  const trimmed = value.trim();
  const status = /^\d{3}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!(status >= 100 && status <= 599)) {
    throw new CfLogSearchError("CONFIG", `--status "${value}" is not an HTTP status code (an integer from 100 to 599)`);
  }
  return status;
}

/**
 * `--query`/`--exclude-query` are matched word by word with every word
 * required (see `buildSearchQuery`), so three kinds of input would quietly
 * answer something other than what was meant, and are rejected instead:
 * text with no word in it at all (letters, decimal digits or emoji — an
 * approximation of the cluster's standard analyzer, which has the final
 * say); operator syntax such as AND/OR/NOT or `-word`, which is no operator
 * there — the analyzer keeps the word and drops the sign, so `error -timeout`
 * would require "timeout", the opposite of what was meant; and a `*` at a
 * word's edge, which the analyzer drops, so `conn*` would match only the word
 * "conn".
 */
function requireSearchableText(flag: string, value: string): string {
  if (!WORD_CHARACTER.test(value)) {
    throw new CfLogSearchError("CONFIG", `${flag} "${value}" has no letter or digit to match on — the message is matched word by word`);
  }
  if (OPERATOR_SYNTAX.test(value)) {
    const alternatives = flag === "--exclude-query" ? "repeat --exclude-query once per OR alternative" : "run one search per OR alternative, use --exclude-query for NOT";
    throw new CfLogSearchError(
      "CONFIG",
      `${flag} "${value}" has no AND/OR/NOT, &&/|| or +/-/! operator syntax: every word is required. Drop AND, ${alternatives}, or write the word in lower case to match it literally`,
    );
  }
  if (WILDCARD.test(value)) {
    throw new CfLogSearchError("CONFIG", `${flag} "${value}" uses a * wildcard, but words only match whole: give the full word instead`);
  }
  return value;
}

/**
 * Commander keeps only the last of a repeated single-value option; next to
 * the repeatable --exclude-* flags that silently drops a filter, so a repeat
 * is rejected. Commander passes an option's default as `previous` on its
 * first use, so a wrapped option must not have one.
 */
function once<T>(flag: string, parse: (value: string) => T): (value: string, previous: T | undefined) => T {
  return (value, previous) => {
    if (previous !== undefined) {
      const hint = flag === "--query" ? " (put every word in one --query)" : "";
      throw new CfLogSearchError("CONFIG", `${flag} was given more than once — it takes a single value${hint}`);
    }
    return parse(value);
  };
}

function asGiven(value: string): string {
  return value;
}

function collectExcludedQuery(value: string, previous: readonly string[]): readonly string[] {
  return collectRepeatable(requireSearchableText("--exclude-query", value), previous);
}

/** Registers the row filters `search` and `count` share, so the two can never accept different filters. */
export function withLogFilterOptions(command: Command): Command {
  return command
    .option("--app <name>", "filter by CF app name", once("--app", asGiven))
    .option("--log-space <name>", "filter by CF space name (the logs' own space_name field — see --space for which space to connect to)", once("--log-space", asGiven))
    .option("--level <level>", "filter by exact log level (debug, info, warn, error, ...) — APP-log rows only, RTR rows have none", once("--level", asGiven))
    .option("--logger <name>", "filter by exact logger name — APP-log rows only", once("--logger", asGiven))
    .option("--source-type <type>", "filter by source type: RTR, APP/PROC/WEB, CELL, STG, API, or an APP/TASK/<id>", once("--source-type", asGiven))
    .option(
      "--query <text>",
      "full-text match on the log message: every word must appear, in any order; plain words only, no AND/OR/NOT, +/-/! or * wildcard syntax, and letters joined by . : _ or ' count as one word (rows with a message; RTR rows have none)",
      once("--query", (value) => requireSearchableText("--query", value)),
    )
    .option("--exclude-logger <name>", "drop rows from this exact logger, e.g. a chatty one drowning out the rest (repeatable; RTR rows are never dropped)", collectRepeatable, [])
    .option("--exclude-query <text>", "drop rows whose message contains every word of <text>, in any order (repeatable; RTR rows are never dropped)", collectExcludedQuery, [])
    .option("--vcap-request-id <id>", "filter by the exact per-hop request id (see `trace <id> --with-span` to pull the correlated OTel spans)", once("--vcap-request-id", asGiven))
    .option("--correlation-id <id>", "filter by the coarser end-to-end business-transaction id (many requests share one)", once("--correlation-id", asGiven))
    .option("--status <code>", "filter RTR rows by exact HTTP response status code", once("--status", parseStatusOption));
}

export function toLogSearchFilters(opts: LogFilterOpts): LogSearchFilters {
  return {
    ...(opts.app === undefined ? {} : { app: opts.app }),
    ...(opts.logSpace === undefined ? {} : { space: opts.logSpace }),
    ...(opts.level === undefined ? {} : { level: opts.level }),
    ...(opts.logger === undefined ? {} : { logger: opts.logger }),
    ...(opts.sourceType === undefined ? {} : { sourceType: opts.sourceType }),
    ...(opts.query === undefined ? {} : { query: opts.query }),
    ...(opts.vcapRequestId === undefined ? {} : { vcapRequestId: opts.vcapRequestId }),
    ...(opts.correlationId === undefined ? {} : { correlationId: opts.correlationId }),
    ...(opts.status === undefined ? {} : { status: opts.status }),
    ...(opts.since === undefined ? {} : { since: opts.since }),
    ...(opts.until === undefined ? {} : { until: opts.until }),
    excludeLoggers: opts.excludeLogger,
    excludeQueries: opts.excludeQuery,
  };
}
