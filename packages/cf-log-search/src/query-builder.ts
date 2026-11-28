import { DEFAULT_SINCE } from "./config.js";

export interface LogSearchFilters {
  readonly app?: string;
  readonly space?: string;
  readonly level?: string;
  readonly logger?: string;
  readonly sourceType?: string;
  readonly since?: string;
  readonly until?: string;
  readonly query?: string;
  readonly vcapRequestId?: string;
  readonly correlationId?: string;
  readonly status?: number;
  /** Router rows with this HTTP method, as the router logs it (upper case). */
  readonly method?: string;
  /** Router rows whose request (path plus query string) starts with this. */
  readonly pathPrefix?: string;
  /** Router rows that took at least this many milliseconds. */
  readonly minResponseMs?: number;
  /** Drop rows whose `logger` is exactly one of these — one chatty logger can be nearly all of a level's volume. */
  readonly excludeLoggers?: readonly string[];
  /** Drop rows whose message contains every word of any one of these texts (the negation of `query`). */
  readonly excludeQueries?: readonly string[];
}

type KeywordFilterKey = "app" | "space" | "level" | "logger" | "sourceType" | "vcapRequestId" | "correlationId";

const KEYWORD_FILTER_FIELDS: readonly (readonly [KeywordFilterKey, string])[] = [
  ["app", "app_name.keyword"],
  ["space", "space_name.keyword"],
  ["level", "level.keyword"],
  ["logger", "logger.keyword"],
  ["sourceType", "source_type.keyword"],
  ["vcapRequestId", "vcap_request_id.keyword"],
  ["correlationId", "correlation_id.keyword"],
];

const DURATION_PATTERN = /^([1-9]\d*)(s|m|h|d)$/;
const DURATION_UNIT_MS: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
/** OpenSearch's date parser takes at most nine fraction digits (nanoseconds). */
const ABSOLUTE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const OFFSET_PATTERN = /^([+-])(\d{2}):?(\d{2})$/;
/** java.time's ZoneOffset range, which OpenSearch parses offsets with. */
const MAX_OFFSET_MINUTES = 18 * 60;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) {
    return 29;
  }
  return DAYS_IN_MONTH[month - 1] ?? 31;
}

interface TimeBound {
  /** What OpenSearch is sent. */
  readonly text: string;
  /** Whole milliseconds since the epoch, and the nanoseconds past them, so ordering is exact. */
  readonly epochMs: number;
  readonly subMsNanos: number;
  /** A date with no time of day, which means its midnight. */
  readonly dateOnly: boolean;
}

/** `Date.UTC` reads a year below 100 as 19xx, so the year is set on its own. */
function utcMillis(year: number, month: number, day: number, hour: number, minute: number, second: number): number {
  const date = new Date(Date.UTC(2000, month - 1, day, hour, minute, second));
  date.setUTCFullYear(year);
  return date.getTime();
}

function compareBounds(a: TimeBound, b: TimeBound): number {
  return a.epochMs - b.epochMs || a.subMsNanos - b.subMsNanos;
}

function invalidBound(flagName: string, value: string, problem: string): Error {
  return new Error(`${flagName} "${value}" ${problem}`);
}

function offsetMinutes(offset: string, flagName: string, value: string): number {
  const match = OFFSET_PATTERN.exec(offset);
  if (match === null) {
    return 0;
  }
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  const total = hours * 60 + minutes;
  if (minutes > 59 || total > MAX_OFFSET_MINUTES) {
    throw invalidBound(flagName, value, "has an invalid UTC offset (expected Z or +HH:MM up to 18:00)");
  }
  return match[1] === "-" ? -total : total;
}

/**
 * OpenSearch fills in whatever an absolute value leaves out — and for an
 * `lte` bound it rounds up, so `--until 2026-09-12` reached the end of that
 * day and `--until …T10:00:00` the end of that second — and reads a value
 * without an offset as UTC, where `Date.parse` uses the local zone. So the
 * bound is sent as an exact instant: midnight for a date alone, `.000` for a
 * missing fraction, `Z` for a missing offset. The digits typed are kept as
 * they are, so a fraction finer than milliseconds still reaches the server.
 * The calendar and the clock are checked here too: `Date.parse` rolls
 * `2026-02-30` over to March and reads `T24:00` as the next midnight, while
 * OpenSearch's `strict_date_optional_time` rejects both.
 */
function resolveAbsoluteInstant(value: string, flagName: string): TimeBound {
  const match = ABSOLUTE_PATTERN.exec(value);
  if (match === null) {
    throw invalidBound(
      flagName,
      value,
      "is not a recognized relative duration (15m, 2h, 1d) or absolute ISO-8601 instant (2026-09-12, 2026-09-12T10:00, 2026-09-12T10:00:00Z)",
    );
  }
  const [, yearText = "", monthText = "", dayText = "", hourText = "00", minuteText = "00", secondText = "00", fraction = ".000", offset = "Z"] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (month < 1 || month > 12) {
    throw invalidBound(flagName, value, "has an invalid month");
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    throw invalidBound(flagName, value, "has an invalid day for that month");
  }
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (hour > 23 || minute > 59 || second > 59) {
    throw invalidBound(flagName, value, "has an invalid time of day (hours 00-23, minutes and seconds 00-59)");
  }
  const offsetMs = offsetMinutes(offset, flagName, value) * 60_000;
  const nanos = fraction.slice(1).padEnd(9, "0");
  return {
    text: `${yearText}-${monthText}-${dayText}T${hourText}:${minuteText}:${secondText}${fraction}${offset}`,
    epochMs: utcMillis(year, month, day, hour, minute, second) + Number(nanos.slice(0, 3)) - offsetMs,
    subMsNanos: Number(nanos.slice(3)),
    dateOnly: match[4] === undefined,
  };
}

function resolveBound(value: string, flagName: string, now: Date): TimeBound {
  const durationMatch = DURATION_PATTERN.exec(value.trim());
  if (durationMatch === null) {
    return resolveAbsoluteInstant(value, flagName);
  }
  const amount = Number(durationMatch[1]);
  const unitMs = DURATION_UNIT_MS[durationMatch[2] ?? "m"] ?? 60_000;
  const epochMs = now.getTime() - amount * unitMs;
  return { text: new Date(epochMs).toISOString(), epochMs, subMsNanos: 0, dateOnly: false };
}

export function resolveTimeBound(value: string | undefined, flagName: string, now: Date): string | undefined {
  return value === undefined ? undefined : resolveBound(value, flagName, now).text;
}

export interface TimeRange {
  readonly gte?: string;
  readonly lte?: string;
}

/**
 * Both bounds are inclusive, so equal ones are a one-instant window — what
 * pasting one row's timestamp into both finds. A date-only `--until` equal to
 * `--since` is the exception: it reads as "that day" but means its first
 * instant, so it is refused with the way to get the whole day.
 */
function checkOrder(since: TimeBound, until: TimeBound, sinceGiven: boolean): void {
  const order = compareBounds(since, until);
  if (order < 0) {
    return;
  }
  if (!sinceGiven) {
    const relation = order > 0 ? "earlier than" : "the same instant as";
    throw new Error(`--until (${until.text}) is ${relation} the default --since ${DEFAULT_SINCE} (${since.text}); pass --since explicitly`);
  }
  if (order === 0 && until.dateOnly) {
    throw new Error(
      `--since and --until are the same instant (${since.text}) — a date-only --until is the start of that day, not its end: pass the next day to cover all of it`,
    );
  }
  if (order > 0) {
    throw new Error(`--since (${since.text}) is later than --until (${until.text})`);
  }
}

export function resolveTimeRange(sinceRaw: string | undefined, untilRaw: string | undefined, now: () => Date = () => new Date()): TimeRange {
  const nowValue = now();
  const since = resolveBound(sinceRaw ?? DEFAULT_SINCE, "--since", nowValue);
  if (untilRaw === undefined) {
    return { gte: since.text };
  }
  const until = resolveBound(untilRaw, "--until", nowValue);
  checkOrder(since, until, sinceRaw !== undefined);
  return { gte: since.text, lte: until.text };
}

/**
 * Every word must appear, in any order. A bare `match` ORs the words and
 * the rows are sorted by time, not score, so any row holding any one word
 * ("to", "the") matched — verified live: a multi-word error message matched
 * far more rows than the ones that contain it.
 */
function messageMatch(text: string): Record<string, unknown> {
  return { match: { msg: { query: text, operator: "and" } } };
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function buildFilterClauses(filters: LogSearchFilters, now: () => Date): Record<string, unknown>[] {
  const filter: Record<string, unknown>[] = [];
  filter.push({ range: { "@timestamp": resolveTimeRange(filters.since, filters.until, now) } });
  for (const [key, field] of KEYWORD_FILTER_FIELDS) {
    const value = filters[key];
    if (value !== undefined) {
      filter.push({ term: { [field]: value } });
    }
  }
  if (filters.status !== undefined) {
    filter.push({ term: { response_status: filters.status } });
  }
  if (filters.method !== undefined) {
    filter.push({ term: { "method.keyword": filters.method } });
  }
  if (filters.pathPrefix !== undefined) {
    // `request.keyword` is the one keyword sub-field without an `ignore_above` cut-off, so a long URL still matches.
    filter.push({ prefix: { "request.keyword": filters.pathPrefix } });
  }
  if (filters.minResponseMs !== undefined) {
    filter.push({ range: { response_time_ms: { gte: filters.minResponseMs } } });
  }
  return filter;
}

function buildExclusionClauses(filters: LogSearchFilters): Record<string, unknown>[] {
  const mustNot: Record<string, unknown>[] = [];
  if (filters.excludeLoggers !== undefined && filters.excludeLoggers.length > 0) {
    mustNot.push({ terms: { "logger.keyword": [...filters.excludeLoggers] } });
  }
  for (const text of filters.excludeQueries ?? []) {
    if (hasText(text)) {
      mustNot.push(messageMatch(text));
    }
  }
  return mustNot;
}

/**
 * Structured filters go under `bool.filter` (non-scoring, exact `.keyword`
 * sub-field matches — verified present with an `ignore_above` `.keyword`
 * multi-field on `app_name`/`space_name`/`level`/`source_type`/
 * `correlation_id`/`vcap_request_id`/`msg` in every backing-index
 * generation checked). Full-text search goes under `bool.must` as an analyzed
 * `match` against `msg`, which every row type but RTR carries, and
 * exclusions under `bool.must_not`, which never drops a row for lacking
 * `logger`/`msg` — so never an RTR row. `logger.keyword` has the same
 * `ignore_above` multi-field in every generation checked since.
 * `response_status` is a real mapped number on RTR documents, so it is
 * filtered as a numeric `term`, never a string.
 */
export function buildSearchQuery(filters: LogSearchFilters, now: () => Date = () => new Date()): Record<string, unknown> {
  const must = hasText(filters.query) ? [messageMatch(filters.query)] : [];
  const filter = buildFilterClauses(filters, now);
  const mustNot = buildExclusionClauses(filters);

  if (must.length === 0 && filter.length === 0 && mustNot.length === 0) {
    return { match_all: {} };
  }
  return {
    bool: {
      ...(must.length > 0 ? { must } : {}),
      ...(filter.length > 0 ? { filter } : {}),
      ...(mustNot.length > 0 ? { must_not: mustNot } : {}),
    },
  };
}
