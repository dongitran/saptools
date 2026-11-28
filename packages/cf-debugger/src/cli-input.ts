import { CfDebuggerError } from "./types.js";

export function readRequiredOption(
  value: string | undefined,
  flag: string,
): string {
  if (value === undefined || value.trim().length === 0) {
    throw new CfDebuggerError("UNSAFE_INPUT", `Missing required option ${flag}.`);
  }
  return value;
}

export function parseOptionalInteger(
  raw: string | undefined,
  label: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new CfDebuggerError("UNSAFE_INPUT", `${label} must be an integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      `${label} must be from ${minimum.toString()} to ${maximum.toString()}.`,
    );
  }
  return value;
}

const MAX_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

export function parseSeconds(
  raw: string | undefined,
  flag: string,
  maximumSeconds = MAX_SECONDS,
): number | undefined {
  let seconds: number | undefined;
  try {
    seconds = parseOptionalInteger(raw, flag, 1, maximumSeconds);
  } catch {
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      maximumSeconds === MAX_SECONDS
        ? `${flag} must be a positive whole number of seconds.`
        : `${flag} must be a whole number of seconds from 1 to ${maximumSeconds.toString()}.`,
    );
  }
  return seconds === undefined ? undefined : seconds * 1000;
}

/**
 * An omitted scope option falls back to the current `cf target`; an explicit empty or padded value
 * is rejected, so an unset shell variable cannot silently mix in the shell's own org or space.
 */
export function readOptionalScopeOption(
  value: string | undefined,
  flag: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value.trim().length === 0) {
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      `${flag} must not be empty; omit it to use the current cf target.`,
    );
  }
  if (value.trim() !== value) {
    throw new CfDebuggerError("UNSAFE_INPUT", `${flag} must not contain surrounding whitespace.`);
  }
  return value;
}
