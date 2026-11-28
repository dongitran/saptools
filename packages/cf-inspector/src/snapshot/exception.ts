import type { CdpProperty, InspectorSession } from "../inspector/types.js";
import type { ExceptionSnapshot, PauseEvent } from "../types.js";

import {
  arrayLengthOf,
  captureFetchedProperties,
  captureProperties,
  countPropertyOmissions,
  MAX_SCOPE_VARIABLES,
  MAX_VARIABLE_DEPTH,
  readOwnProperties,
} from "./properties.js";
import { limitValueLength, markArrayVariable, toStructuredValue } from "./values.js";
import type { LimitedValue } from "./values.js";

interface CdpExceptionData {
  readonly type?: unknown;
  readonly subtype?: unknown;
  readonly description?: unknown;
  readonly value?: unknown;
  readonly objectId?: unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

interface MaterializedObject {
  readonly value: string;
  readonly omittedCount: number;
}

/** The thrown object's own properties, or how to read them when it is an array. */
type ThrownProperties =
  | { readonly kind: "read"; readonly properties: readonly CdpProperty[] }
  | { readonly kind: "array"; readonly objectId: string; readonly arrayLength: number };

async function materializeObject(
  session: InspectorSession,
  thrown: ThrownProperties,
  description: string | undefined,
): Promise<MaterializedObject | undefined> {
  try {
    const captured = thrown.kind === "array"
      ? await captureProperties(
        session,
        thrown.objectId,
        MAX_SCOPE_VARIABLES,
        MAX_VARIABLE_DEPTH,
        Number.MAX_SAFE_INTEGER,
        thrown.arrayLength,
      )
      : await captureFetchedProperties(
        session,
        thrown.properties,
        MAX_SCOPE_VARIABLES,
        MAX_VARIABLE_DEPTH,
        Number.MAX_SAFE_INTEGER,
      );
    if (captured.variables.length === 0) {
      return undefined;
    }
    // Structured like a capture, so a thrown array renders as an array.
    const root = { name: "", value: description ?? "", children: captured.variables };
    const structured = toStructuredValue(thrown.kind === "array" ? markArrayVariable(root) : root);
    return {
      value: JSON.stringify(structured),
      omittedCount: countPropertyOmissions(captured),
    };
  } catch {
    return undefined;
  }
}

async function readExceptionProperties(
  session: InspectorSession,
  objectId: string,
): Promise<readonly CdpProperty[] | undefined> {
  try {
    return await readOwnProperties(session, objectId);
  } catch {
    return undefined;
  }
}

function findPropertyDescription(
  properties: readonly CdpProperty[],
  name: string,
): string | undefined {
  for (const prop of properties) {
    if (prop.name !== name) {
      continue;
    }
    const value = prop.value;
    if (value === undefined) {
      continue;
    }
    if (typeof value.value === "string") {
      return value.value;
    }
    if (typeof value.description === "string") {
      return value.description;
    }
  }
  return undefined;
}

export async function captureException(
  session: InspectorSession,
  pause: PauseEvent,
  maxValueLength: number,
): Promise<ExceptionSnapshot | undefined> {
  if (pause.reason !== "exception" && pause.reason !== "promiseRejection") {
    return undefined;
  }
  const data = pause.data;
  if (typeof data !== "object" || data === null) {
    return { error: "no exception data attached" };
  }
  const candidate = data as CdpExceptionData;
  const type = asString(candidate.type);
  const description = asString(candidate.description);
  if (typeof candidate.value === "string") {
    return buildResult(type, description, JSON.stringify(candidate.value), maxValueLength);
  }
  if (typeof candidate.value === "number" || typeof candidate.value === "boolean") {
    return buildResult(type, description, String(candidate.value), maxValueLength);
  }
  // `throw null` and `throw undefined` carry no object and no description.
  if (candidate.subtype === "null" || candidate.value === null) {
    return buildResult(type, description, "null", maxValueLength);
  }
  if (type === "undefined") {
    return buildResult(type, description, "undefined", maxValueLength);
  }
  const objectId = asString(candidate.objectId);
  if (objectId === undefined) {
    if (description !== undefined) {
      return buildResult(type, description, description, maxValueLength);
    }
    return { error: "exception data has no objectId or value" };
  }
  return await captureThrownObject(session, candidate, objectId, maxValueLength);
}

/** A thrown object, rendered from its properties; an Error keeps its message as the description. */
async function captureThrownObject(
  session: InspectorSession,
  candidate: CdpExceptionData,
  objectId: string,
  maxValueLength: number,
): Promise<ExceptionSnapshot> {
  const type = asString(candidate.type);
  const description = asString(candidate.description);
  // A thrown array is read like a captured one: only the elements shown.
  const arrayLength = arrayLengthOf(candidate);
  const properties = arrayLength === undefined ? await readExceptionProperties(session, objectId) : undefined;
  const message = properties === undefined ? undefined : findPropertyDescription(properties, "message");
  const thrown: ThrownProperties | undefined = arrayLength === undefined
    ? (properties === undefined ? undefined : { kind: "read", properties })
    : { kind: "array", objectId, arrayLength };
  const rendered = thrown === undefined ? undefined : await materializeObject(session, thrown, description);
  if (rendered === undefined) {
    return buildResult(type, description, description ?? "[exception]", maxValueLength);
  }
  return buildResult(type, message ?? description, rendered.value, maxValueLength, rendered.omittedCount);
}

function buildResult(
  type: string | undefined,
  description: string | undefined,
  value: string,
  maxValueLength: number,
  omittedCount = 0,
): ExceptionSnapshot {
  const limitedValue = limitValueLength(value, maxValueLength);
  const limitedDescription = description === undefined
    ? undefined
    : limitValueLength(description, maxValueLength);
  const base: ExceptionSnapshot = {
    value: limitedValue.text,
    ...exceptionTruncationFields(limitedValue, limitedDescription),
  };
  const withType = type === undefined ? base : { ...base, type };
  const withDescription = limitedDescription === undefined
    ? withType
    : { ...withType, description: limitedDescription.text };
  return omittedCount === 0
    ? withDescription
    : { ...withDescription, truncated: true, omittedCount };
}

function exceptionTruncationFields(
  value: LimitedValue,
  description: LimitedValue | undefined,
): Pick<
  ExceptionSnapshot,
  "truncated" | "originalLength" | "valueOriginalLength" | "descriptionOriginalLength"
> {
  const valueLength = value.truncated ? value.originalLength : undefined;
  const descriptionLength = description?.truncated === true
    ? description.originalLength
    : undefined;
  const lengths = [valueLength, descriptionLength].filter(
    (length): length is number => length !== undefined,
  );
  if (lengths.length === 0) {
    return {};
  }
  return {
    truncated: true,
    originalLength: Math.max(...lengths),
    ...(valueLength === undefined ? {} : { valueOriginalLength: valueLength }),
    ...(descriptionLength === undefined
      ? {}
      : { descriptionOriginalLength: descriptionLength }),
  };
}
