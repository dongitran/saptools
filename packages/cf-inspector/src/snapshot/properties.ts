import { getPrimitiveValue, getProperties } from "../inspector/runtime.js";
import { sendEvaluation } from "../inspector/terminationGate.js";
import type { CdpProperty, InspectorSession } from "../inspector/types.js";
import type { VariableSnapshot } from "../types.js";

import {
  ARRAY_DESCRIPTION,
  formatPrimitive,
  isPrimitive,
  limitValueLength,
  markArrayVariable,
  textTruncationFields,
} from "./values.js";

export const MAX_SCOPE_VARIABLES = 20;
export const MAX_CHILD_VARIABLES = 8;
export const MAX_VARIABLE_DEPTH = 2;

/**
 * Arrays and typed arrays longer than this are not read in full. V8 answers
 * with one property per element, so the target stays paused while it
 * serializes them all, and past 100 MiB the WebSocket closes the connection.
 * Only the elements that are shown are read instead.
 */
export const LARGE_ARRAY_LENGTH = 1_000;

/**
 * Subtypes whose own properties say little about them, so their description
 * is the better rendering, at any depth: a RegExp has only `lastIndex`, and
 * the entries of a Map or Set, or the time of a Date, are no properties at
 * all. A property added to one, such as `map[5] = "five"`, would otherwise
 * stand in for the whole value.
 */
export const DESCRIPTION_ONLY_SUBTYPES: ReadonlySet<unknown> = new Set([
  "regexp",
  "map",
  "set",
  "weakmap",
  "weakset",
  "date",
  "promise",
]);

/** Classes of boxed values, which are written as the primitive they hold. */
const BOXED_CLASSES: ReadonlySet<unknown> = new Set(["Number", "String", "Boolean", "BigInt", "Symbol"]);

/** True for a boxed value, such as `new Number(3)`, which V8 describes by its class only. */
export function isBoxedValue(value: CdpProperty["value"]): value is NonNullable<CdpProperty["value"]> & { readonly objectId: string } {
  return value?.type === "object" && value.subtype === undefined && BOXED_CLASSES.has(value.className) &&
    typeof value.objectId === "string";
}

/** A boxed value as the primitive it holds, one round trip each; any other value as it is. */
export async function unboxValue<T extends CdpProperty["value"]>(
  session: InspectorSession,
  value: T,
): Promise<T | NonNullable<CdpProperty["value"]>> {
  if (!isBoxedValue(value)) {
    return value;
  }
  return await getPrimitiveValue(session, value.objectId) ?? value;
}

async function unboxProperty(session: InspectorSession, prop: CdpProperty): Promise<CdpProperty> {
  return isBoxedValue(prop.value) ? { ...prop, value: await unboxValue(session, prop.value) } : prop;
}

interface DescribedProperty {
  value: string;
  type?: string;
  objectId?: string;
  /** Element count of an array or typed array. */
  arrayLength?: number;
}

export interface CapturedProperties {
  readonly variables: readonly VariableSnapshot[];
  readonly omittedCount?: number;
}

interface RemoteObjectShape {
  readonly subtype?: unknown;
  readonly description?: unknown;
}

/** The element count of an array or typed array, read from its description. */
export function arrayLengthOf(remote: RemoteObjectShape | undefined): number | undefined {
  if (remote?.subtype !== "array" && remote?.subtype !== "typedarray") {
    return undefined;
  }
  const match = typeof remote.description === "string"
    ? ARRAY_DESCRIPTION.exec(remote.description)
    : null;
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function buildDescribed(
  value: string,
  type: string | undefined,
  objectId?: string,
  arrayLength?: number,
): DescribedProperty {
  const base: DescribedProperty = { value };
  if (type !== undefined) {
    base.type = type;
  }
  if (objectId !== undefined) {
    base.objectId = objectId;
  }
  if (arrayLength !== undefined) {
    base.arrayLength = arrayLength;
  }
  return base;
}

function isFunctionRemote(remote: unknown): boolean {
  return typeof remote === "object" && remote !== null && Reflect.get(remote, "type") === "function";
}

function describeAccessor(prop: CdpProperty): string {
  const getter = isFunctionRemote(prop.get);
  const setter = isFunctionRemote(prop.set);
  if (getter && setter) {
    return "[getter/setter]";
  }
  if (getter) {
    return "[getter]";
  }
  return setter ? "[setter]" : "undefined";
}

export function describeProperty(prop: CdpProperty): DescribedProperty {
  const value = prop.value;
  if (value === undefined) {
    return { value: describeAccessor(prop) };
  }
  const type = typeof value.type === "string" ? value.type : undefined;
  const objectId = typeof value.objectId === "string" ? value.objectId : undefined;
  if (type === "undefined") {
    return buildDescribed("undefined", type);
  }
  if (value.subtype === "null" || value.value === null) {
    return buildDescribed("null", type);
  }
  if (type === "string" && typeof value.value === "string") {
    return buildDescribed(JSON.stringify(value.value), type);
  }
  if (
    (type === "number" || type === "boolean" || type === "bigint" || type === "symbol") &&
    isPrimitive(value.value)
  ) {
    return buildDescribed(formatPrimitive(value.value), type);
  }
  if (typeof value.description === "string") {
    // Without an objectId the value is not expanded.
    const expandable = DESCRIPTION_ONLY_SUBTYPES.has(value.subtype) ? undefined : objectId;
    return buildDescribed(value.description, type, expandable, arrayLengthOf(value));
  }
  if (isPrimitive(value.value)) {
    return buildDescribed(formatPrimitive(value.value), type);
  }
  if (objectId === undefined) {
    return buildDescribed("undefined", type);
  }
  return buildDescribed("[object]", type, objectId);
}

function isExpandable(type: string | undefined): boolean {
  return type === "object" || type === "function";
}

/** Own properties of a remote object, without previews: rendering never reads them. */
export async function readOwnProperties(
  session: InspectorSession,
  objectId: string,
): Promise<readonly CdpProperty[]> {
  return await getProperties(session, objectId, { generatePreview: false });
}

interface PropertyRead {
  readonly properties: readonly CdpProperty[];
  /** How many own properties the object has, including those not read. */
  readonly total: number;
}

function isIndexName(name: unknown): boolean {
  return typeof name === "string" && /^(?:0|[1-9]\d*)$/u.test(name);
}

/**
 * Copies the first `count` elements into a new array, element by element and
 * leaving holes out. `Array.prototype.slice` would construct an array
 * subclass through its constructor, which the side-effect guard refuses.
 */
const COPY_ARRAY_HEAD = [
  "function (count) {",
  "  const head = [];",
  "  const end = Math.min(this.length, count);",
  "  for (let i = 0; i < end; i += 1) { if (i in this) { head[i] = this[i]; } }",
  "  return head;",
  "}",
].join("\n");

/**
 * The first `count` elements of a large array, read through a short copy of
 * them; holes are left out. The copy inherits the object group of the array,
 * so it is released with the capture.
 */
async function readArrayHead(
  session: InspectorSession,
  objectId: string,
  count: number,
): Promise<readonly CdpProperty[]> {
  try {
    const sliced = await sendEvaluation<{ readonly result?: { readonly objectId?: unknown } }>(
      session,
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: COPY_ARRAY_HEAD,
        arguments: [{ value: count }],
        silent: true,
        generatePreview: false,
        throwOnSideEffect: true,
      },
    );
    const headId = sliced.result?.objectId;
    if (typeof headId !== "string") {
      return [];
    }
    return (await readOwnProperties(session, headId)).filter((prop) => isIndexName(prop.name));
  } catch {
    return [];
  }
}

/**
 * The own properties that count as entries of an object. An array's own
 * `length` is not one: it is shown when there is room, but never counted as
 * omitted.
 */
function countEntries(properties: readonly CdpProperty[], arrayLength: number | undefined): number {
  return arrayLength === undefined
    ? properties.length
    : properties.filter((prop) => prop.name !== "length").length;
}

async function readPropertiesWithin(
  session: InspectorSession,
  objectId: string,
  limit: number,
  arrayLength: number | undefined,
): Promise<PropertyRead> {
  if (arrayLength === undefined || arrayLength <= LARGE_ARRAY_LENGTH) {
    const properties = await readOwnProperties(session, objectId);
    return { properties, total: countEntries(properties, arrayLength) };
  }
  const [named, head] = await Promise.all([
    getProperties(session, objectId, { generatePreview: false, nonIndexedPropertiesOnly: true }),
    readArrayHead(session, objectId, limit),
  ]);
  return { properties: [...head, ...named], total: arrayLength + countEntries(named, arrayLength) };
}

export async function captureProperties(
  session: InspectorSession,
  objectId: string,
  limit: number,
  depth: number,
  maxValueLength: number,
  arrayLength?: number,
): Promise<CapturedProperties> {
  const read = await readPropertiesWithin(session, objectId, limit, arrayLength);
  return await captureFetchedProperties(
    session,
    read.properties,
    limit,
    depth,
    maxValueLength,
    read.total,
    arrayLength,
  );
}

/**
 * Like `captureProperties`, for properties the caller has already read.
 * `total` counts entries as `countEntries` does for `arrayLength`.
 */
export async function captureFetchedProperties(
  session: InspectorSession,
  properties: readonly CdpProperty[],
  limit: number,
  depth: number,
  maxValueLength: number,
  total = properties.length,
  arrayLength?: number,
): Promise<CapturedProperties> {
  const limited = properties.slice(0, limit);
  const variables = await Promise.all(
    limited.map(async (prop): Promise<VariableSnapshot> => {
      return await captureProperty(session, prop, depth, maxValueLength);
    }),
  );
  const omittedCount = Math.max(total - countEntries(limited, arrayLength), 0);
  return omittedCount === 0 ? { variables } : { variables, omittedCount };
}

async function captureProperty(
  session: InspectorSession,
  prop: CdpProperty,
  depth: number,
  maxValueLength: number,
): Promise<VariableSnapshot> {
  const name = typeof prop.name === "string" ? prop.name : "?";
  const described = describeProperty(await unboxProperty(session, prop));
  const capturedChildren = await capturePropertyChildren(
    session,
    described,
    depth,
    maxValueLength,
  );
  const limited = limitValueLength(described.value, maxValueLength);
  const base: VariableSnapshot = {
    name,
    value: limited.text,
    ...textTruncationFields(limited),
  };
  const withType = described.type === undefined ? base : { ...base, type: described.type };
  const children = capturedChildren?.variables;
  const withChildren = children === undefined || children.length === 0
    ? withType
    : { ...withType, children };
  const omittedCount = capturedChildren?.omittedCount ?? 0;
  const variable = omittedCount === 0
    ? withChildren
    : { ...withChildren, truncated: true as const, omittedCount };
  return described.arrayLength === undefined ? variable : markArrayVariable(variable);
}

async function capturePropertyChildren(
  session: InspectorSession,
  described: DescribedProperty,
  depth: number,
  maxValueLength: number,
): Promise<CapturedProperties | undefined> {
  if (described.objectId === undefined || !isExpandable(described.type)) {
    return undefined;
  }
  if (depth <= 0) {
    return await countDepthOmissions(session, described.objectId, described.arrayLength);
  }
  try {
    return await captureProperties(
      session,
      described.objectId,
      MAX_CHILD_VARIABLES,
      depth - 1,
      maxValueLength,
      described.arrayLength,
    );
  } catch {
    return undefined;
  }
}

async function countDepthOmissions(
  session: InspectorSession,
  objectId: string,
  arrayLength: number | undefined,
): Promise<CapturedProperties | undefined> {
  try {
    const count = arrayLength === undefined || arrayLength <= LARGE_ARRAY_LENGTH
      ? countEntries(await readOwnProperties(session, objectId), arrayLength)
      : arrayLength + countEntries(await getProperties(session, objectId, {
        generatePreview: false,
        nonIndexedPropertiesOnly: true,
      }), arrayLength);
    return count === 0 ? undefined : { variables: [], omittedCount: count };
  } catch {
    return undefined;
  }
}

export function countPropertyOmissions(captured: CapturedProperties): number {
  return (captured.omittedCount ?? 0) + captured.variables.reduce((total, variable) => {
    const childOmissions = variable.children === undefined
      ? 0
      : countPropertyOmissions({ variables: variable.children });
    return total + (variable.omittedCount ?? 0) + childOmissions;
  }, 0);
}
