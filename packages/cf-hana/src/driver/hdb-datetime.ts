/**
 * Date and time text for DATE, TIME and TIMESTAMP placeholders. hdb finds a
 * date or time anywhere in the text with fixed-width patterns and checks no
 * ranges, so "x2026-01-02y" bound 2026-01-02 and "03:04:05 PM" bound
 * 03:04:05, while forms HANA's own literals take ("2026-09-18" for a
 * TIMESTAMP, "2026/01/02", "3:04") failed. These parsers read the whole
 * (trimmed) text, check the calendar and the clock, and return the text hdb
 * parses: YYYY-MM-DD, HH:MM:SS[.fff] and YYYY-MM-DD HH:MM:SS[.fff].
 */

interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

interface ClockTime {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** The digits after the decimal point, as given. */
  readonly fraction: string | undefined;
}

interface Timestamp {
  readonly date: CalendarDate;
  readonly time: ClockTime | undefined;
}

/** YYYY-M-D or YYYY/M/D (one separator throughout), or YYYYMMDD. */
const DATE_TEXT = /^(\d{4})(?:([-/])(\d{1,2})\2(\d{1,2})|(\d{2})(\d{2}))$/;
/** H:MM, optionally :SS and a fraction, optionally AM or PM. */
const CLOCK_TEXT = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?: *([AaPp])[Mm])?$/;
/**
 * A trailing Z or UTC offset. hdb ignores it, and so do HANA's literals. The
 * spaces before it are trimmed separately: a leading " *" backtracks
 * quadratically over a long run of spaces.
 */
const UTC_OFFSET = /(?:[Zz]|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)$/;
/** A date, then optionally T or spaces and a time. */
const DATE_THEN_TIME = /^([^\sTt]+)(?:(?:[Tt]| +)(.+))?$/;
const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const GREGORIAN_FROM_YEAR = 1582;
const LAST_HOUR = 23;
const LAST_MINUTE = 59;
const LAST_SECOND = 59;
const MILLISECONDS_PER_MINUTE = 60_000;
const MIDNIGHT = "00:00:00";

/**
 * hdb's calendar code (lib/util/calendar.js), which follows HANA's day
 * numbers, counts dates before 1582-10-15 in the Julian calendar, where every
 * fourth year is a leap year. That rule only adds leap days, so a date that
 * HANA might take is left for HANA to judge rather than refused here.
 */
function isLeapYear(year: number): boolean {
  if (year % 4 !== 0) {
    return false;
  }
  return year < GREGORIAN_FROM_YEAR || year % 100 !== 0 || year % 400 === 0;
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  const monthDays = DAYS_IN_MONTH[month - 1];
  if (year < 1 || monthDays === undefined) {
    return false;
  }
  const lastDay = month === 2 && isLeapYear(year) ? monthDays + 1 : monthDays;
  return day >= 1 && day <= lastDay;
}

function parseDate(text: string): CalendarDate | undefined {
  const match = DATE_TEXT.exec(text);
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[3] ?? match[5]);
  const day = Number(match[4] ?? match[6]);
  return isCalendarDate(year, month, day) ? { year, month, day } : undefined;
}

/** The hour on a 24-hour clock, with 12 AM as 0 and 12 PM as 12. */
function toHour24(hour: number, meridiem: string | undefined): number | undefined {
  if (meridiem === undefined) {
    return hour <= LAST_HOUR ? hour : undefined;
  }
  if (hour < 1 || hour > 12) {
    return undefined;
  }
  return (hour % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
}

function parseTime(text: string): ClockTime | undefined {
  const match = CLOCK_TEXT.exec(text.replace(UTC_OFFSET, "").trimEnd());
  if (match === null) {
    return undefined;
  }
  const hour = toHour24(Number(match[1]), match[5]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? "0");
  if (hour === undefined || minute > LAST_MINUTE || second > LAST_SECOND) {
    return undefined;
  }
  return { hour, minute, second, fraction: match[4] };
}

function parseTimestamp(text: string): Timestamp | undefined {
  const match = DATE_THEN_TIME.exec(text);
  const date = parseDate(match?.[1] ?? "");
  if (match === null || date === undefined) {
    return undefined;
  }
  const timeText = match[2];
  if (timeText === undefined) {
    return { date, time: undefined };
  }
  const time = parseTime(timeText);
  return time === undefined ? undefined : { date, time };
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function formatDate(date: CalendarDate): string {
  return `${pad(date.year, 4)}-${pad(date.month, 2)}-${pad(date.day, 2)}`;
}

/**
 * hdb rounds the seconds to whole milliseconds, which would send 59.9996 as
 * second 60; such a fraction is cut to .999 instead.
 */
function formatSeconds(second: number, fraction: string | undefined): string {
  const text = fraction === undefined ? pad(second, 2) : `${pad(second, 2)}.${fraction}`;
  return Math.round(Number(text) * 1000) < MILLISECONDS_PER_MINUTE ? text : `${String(LAST_SECOND)}.999`;
}

function formatTime(time: ClockTime): string {
  return `${pad(time.hour, 2)}:${pad(time.minute, 2)}:${formatSeconds(time.second, time.fraction)}`;
}

/** The DATE text for a date or a timestamp, or undefined when `text` is neither. */
export function canonicalDate(text: string): string | undefined {
  const timestamp = parseTimestamp(text);
  return timestamp === undefined ? undefined : formatDate(timestamp.date);
}

/** The TIME text for a time or a timestamp that has one, or undefined. */
export function canonicalTime(text: string): string | undefined {
  const time = parseTime(text) ?? parseTimestamp(text)?.time;
  return time === undefined ? undefined : formatTime(time);
}

/** The TIMESTAMP text for a timestamp, or for a date at midnight, or undefined. */
export function canonicalTimestamp(text: string): string | undefined {
  const timestamp = parseTimestamp(text);
  if (timestamp === undefined) {
    return undefined;
  }
  const time = timestamp.time === undefined ? MIDNIGHT : formatTime(timestamp.time);
  return `${formatDate(timestamp.date)} ${time}`;
}
