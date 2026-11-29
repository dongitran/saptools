import { CfInspectorError } from "../types.js";
import type { VariableSnapshot } from "../types.js";

export const DEFAULT_MAX_VALUE_LENGTH = 131_072;
export const DEFAULT_STREAM_MAX_VALUE_LENGTH = 4_096;

export interface TruncatedValue {
  readonly text: string;
  readonly truncated: true;
  readonly originalLength: number;
}

export interface CompleteValue {
  readonly text: string;
  readonly truncated: false;
}

export type LimitedValue = TruncatedValue | CompleteValue;

export interface TextTruncationFields {
  readonly truncated?: true;
  readonly originalLength?: number;
}

export function isPrimitive(value: unknown): value is string | number | boolean | bigint | symbol {
  const t = typeof value;
  return t === "string" || t === "number" || t === "boolean" || t === "bigint" || t === "symbol";
}

export function formatPrimitive(value: string | number | boolean | bigint | symbol): string {
  if (typeof value === "symbol") {
    return value.toString();
  }
  if (typeof value === "bigint") {
    return `${value.toString()}n`;
  }
  return String(value);
}

export function resolveMaxValueLength(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_VALUE_LENGTH;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new CfInspectorError(
      "INVALID_ARGUMENT",
      `Invalid maxValueLength: ${value.toString()} — expected a positive integer`,
    );
  }
  return value;
}

export function limitValueLength(
  raw: string,
  maxValueLength = DEFAULT_MAX_VALUE_LENGTH,
): LimitedValue {
  if (raw.length <= maxValueLength) {
    return { text: raw, truncated: false };
  }
  return {
    text: raw.slice(0, maxValueLength),
    truncated: true,
    originalLength: raw.length,
  };
}

export function textTruncationFields(limited: LimitedValue): TextTruncationFields {
  return limited.truncated
    ? { truncated: true, originalLength: limited.originalLength }
    : {};
}

function parseQuotedString(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" ? parsed : value;
  } catch {
    return value;
  }
}

function parseNumericIndex(name: string): number | undefined {
  const parsed = Number.parseInt(name, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed.toString() !== name) {
    return undefined;
  }
  return parsed;
}

function scalarFromVariable(variable: VariableSnapshot): unknown {
  const value = variable.value;
  if (variable.type === "string") {
    return parseQuotedString(value);
  }
  if (variable.type === "number") {
    const parsed = Number(value);
    // JSON has no form for NaN, the infinities, or -0, so they stay text.
    return Number.isFinite(parsed) && !Object.is(parsed, -0) ? parsed : value;
  }
  if (variable.type === "boolean") {
    if (value === "true") {
      return true;
    }
    if (value === "false") {
      return false;
    }
  }
  if (variable.type === "undefined") {
    return "[undefined]";
  }
  if (variable.type === "bigint") {
    return value;
  }
  return value === "null" ? null : value;
}

/**
 * V8's description of an array, typed array, or array subclass, such as
 * `Array(3)` or `Batch(3)`. A Map or Set is described the same way, so it
 * only applies to a remote object whose subtype says array.
 */
export const ARRAY_DESCRIPTION = /^[A-Za-z_$][\w$]*\((\d+)\)$/u;

/** Descriptions only the built-in arrays and typed arrays have. */
const BUILT_IN_ARRAY_DESCRIPTION =
  /^(?:Array|Buffer|(?:Int8|Uint8|Uint8Clamped|Int16|Uint16|Int32|Uint32|Float16|Float32|Float64|BigInt64|BigUint64)Array)\(\d+\)$/u;

/** Variables captured from a remote object with an array or typed array subtype. */
const arrayVariables = new WeakSet<VariableSnapshot>();

/** Marks a captured variable as an array, as V8's subtype for it said. */
export function markArrayVariable<T extends VariableSnapshot>(variable: T): T {
  arrayVariables.add(variable);
  return variable;
}

function isArrayVariable(variable: VariableSnapshot): boolean {
  return arrayVariables.has(variable) || BUILT_IN_ARRAY_DESCRIPTION.test(variable.value);
}

/**
 * The elements of an array as a JSON array, or `undefined` when a JSON array
 * would lose something: named properties besides `length` (such as `index`
 * and `input` on a match result), or elements too sparse for one. Holes are
 * filled with `null`, so an element at a huge index would otherwise allocate
 * that many entries.
 */
function denseElements(children: readonly VariableSnapshot[]): unknown[] | undefined {
  if (children.some((child) => child.name !== "length" && parseNumericIndex(child.name) === undefined)) {
    return undefined;
  }
  const indexed = children.flatMap((child): readonly [number, unknown][] => {
    const index = parseNumericIndex(child.name);
    return index === undefined ? [] : [[index, toStructuredValue(child)]];
  });
  const size = indexed.reduce((max, [index]) => Math.max(max, index + 1), 0);
  if (size > 2 * indexed.length + 16) {
    return undefined;
  }
  const out: unknown[] = Array.from({ length: size }, () => null);
  for (const [index, entry] of indexed) {
    out[index] = entry;
  }
  return out;
}

export function toStructuredValue(variable: VariableSnapshot): unknown {
  const children = variable.children;
  if (children === undefined || children.length === 0) {
    return scalarFromVariable(variable);
  }
  if (isArrayVariable(variable)) {
    const elements = denseElements(children);
    if (elements !== undefined) {
      return elements;
    }
  }
  // Objects, including those keyed by numbers, and sparse arrays keep every
  // child under its own name, so no property is silently dropped.
  const out: Record<string, unknown> = {};
  for (const child of children) {
    out[child.name] = toStructuredValue(child);
  }
  return out;
}
