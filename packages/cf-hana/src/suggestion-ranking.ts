import type { CatalogObjectInfo, CatalogObjectType } from "./metadata-cache.js";
import type { MissingObjectName } from "./suggestions.js";

/** A name and its forms without a plural ending: -S, -ES, and -Y for -IES. */
function singularForms(value: string): readonly string[] {
  const forms = [value];
  if (value.endsWith("IES")) {
    forms.push(`${value.slice(0, -3)}Y`);
  }
  if (value.endsWith("ES")) {
    forms.push(value.slice(0, -2));
  }
  if (value.endsWith("S")) {
    forms.push(value.slice(0, -1));
  }
  return forms;
}

function differOnlyInNumber(left: string, right: string): boolean {
  const leftForms = new Set(singularForms(left));
  return singularForms(right).some((form) => leftForms.has(form));
}

function norm(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, "");
}

function distance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_value, index) => index);
  for (let leftIndex = 1; leftIndex <= a.length; leftIndex += 1) {
    let last = leftIndex - 1;
    previous[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= b.length; rightIndex += 1) {
      const old = previous[rightIndex] ?? 0;
      previous[rightIndex] = Math.min(
        (previous[rightIndex] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) + 1,
        last + (a.charAt(leftIndex - 1) === b.charAt(rightIndex - 1) ? 0 : 1),
      );
      last = old;
    }
  }
  return previous[b.length] ?? 0;
}

/** The two names without the prefix and the suffix they share. */
function differingParts(left: string, right: string): readonly [string, string] {
  let start = 0;
  while (start < left.length && start < right.length && left.charAt(start) === right.charAt(start)) {
    start += 1;
  }
  const room = Math.min(left.length, right.length) - start;
  let end = 0;
  while (end < room && left.charAt(left.length - 1 - end) === right.charAt(right.length - 1 - end)) {
    end += 1;
  }
  return [left.slice(start, left.length - end), right.slice(start, right.length - end)];
}

/** A typo this small (a missing, extra, wrong or swapped letter) counts wherever it is. */
const TYPO_EDITS = 2;

/**
 * Close by edit distance both over the whole name and where the names differ.
 * CAP names share long namespace prefixes, so a sibling whose last word is
 * entirely different is only a few edits away measured against the whole
 * name; measured against the part that differs it is not close at all.
 */
function editScore(requested: string, candidate: string): number {
  const [requestedPart, candidatePart] = differingParts(requested, candidate);
  const edits = distance(requestedPart, candidatePart);
  const length = Math.max(requested.length, candidate.length);
  const closeOverall = edits <= Math.max(3, Math.floor(length * 0.35));
  const closeWhereTheyDiffer =
    edits <= TYPO_EDITS || edits * 2 <= Math.max(requestedPart.length, candidatePart.length);
  return closeOverall && closeWhereTheyDiffer ? Math.round(75 * (1 - edits / length)) : 0;
}

function containmentScore(requested: string, candidate: string): number {
  const gap = Math.abs(candidate.length - requested.length);
  if (candidate.startsWith(requested) || requested.startsWith(candidate)) {
    return 80 - gap;
  }
  return candidate.endsWith(requested) || requested.endsWith(candidate) ? 70 - gap : 0;
}

function score(requested: MissingObjectName, candidate: CatalogObjectInfo): number {
  if (requested.schema !== undefined && norm(requested.schema) !== norm(candidate.schema)) {
    return 0;
  }
  const requestedName = norm(requested.name);
  const candidateName = norm(candidate.name);
  if (requestedName.length === 0 || candidateName.length === 0) {
    return 0;
  }
  if (requestedName === candidateName) {
    return 100;
  }
  if (differOnlyInNumber(requestedName, candidateName)) {
    return 92;
  }
  return Math.max(
    containmentScore(requestedName, candidateName),
    editScore(requestedName, candidateName),
  );
}

export interface NameSuggestion {
  readonly name: string;
}

const TYPE_ORDER: Readonly<Record<CatalogObjectType, number>> = { TABLE: 0, VIEW: 1, SYNONYM: 2 };

/** HANA reported this very object missing, so offering it back would only repeat the failure. */
function isRequestedObject(requested: MissingObjectName, candidate: CatalogObjectInfo): boolean {
  return (
    candidate.name === requested.name &&
    (requested.schema === undefined || requested.schema === candidate.schema)
  );
}

export function rankCatalogSuggestions(
  requested: MissingObjectName,
  candidates: readonly CatalogObjectInfo[],
  limit = 5,
): readonly CatalogObjectInfo[] {
  return candidates
    .filter((candidate) => !isRequestedObject(requested, candidate))
    .map((candidate) => ({ candidate, score: score(requested, candidate) }))
    .filter((item) => item.score >= 45)
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.candidate.schema.localeCompare(right.candidate.schema) ||
        TYPE_ORDER[left.candidate.type] - TYPE_ORDER[right.candidate.type] ||
        left.candidate.name.localeCompare(right.candidate.name),
    )
    .slice(0, limit)
    .map((item) => item.candidate);
}

export function formatSuggestions(suggestions: readonly CatalogObjectInfo[]): string | undefined {
  if (suggestions.length === 0) {
    return undefined;
  }
  return [
    "Did you mean:",
    ...suggestions.map((item) => `  ${item.schema}.${item.name} (${item.type})`),
  ].join("\n");
}

export function rankNameSuggestions<T extends NameSuggestion>(
  requested: string,
  candidates: readonly T[],
  limit = 5,
): readonly T[] {
  const requestedName = { name: requested };
  return candidates
    .map((candidate) => ({
      candidate,
      score: score(requestedName, { schema: "", name: candidate.name, type: "TABLE" }),
    }))
    .filter((item) => item.score >= 45)
    .sort(
      (left, right) =>
        right.score - left.score || left.candidate.name.localeCompare(right.candidate.name),
    )
    .slice(0, limit)
    .map((item) => item.candidate);
}

export function formatColumnSuggestions(suggestions: readonly NameSuggestion[]): string | undefined {
  if (suggestions.length === 0) {
    return undefined;
  }
  return [
    "Did you mean column:",
    ...suggestions.map((item) => `  ${item.name}`),
  ].join("\n");
}
