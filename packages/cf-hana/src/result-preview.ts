import { isTextLobType } from "./lob.js";
import type { SqlParam } from "./types.js";

export type PreviewUnit = "chars" | "bytes";

export interface CellPreview {
  readonly text: string;
  /** True when `text` shows only the start of the value. */
  readonly truncated: boolean;
  /** True when `text` shows a line break or tab of the value as a space. */
  readonly flattened: boolean;
  readonly originalLength: number;
  /** How much of the value `text` shows, in `unit`s. */
  readonly shownLength: number;
  readonly unit: PreviewUnit;
}

function normalizePreviewChar(value: string): string {
  return value === "\r" || value === "\n" || value === "\t" ? " " : value;
}

function previewText(value: string, limit: number): CellPreview {
  let originalLength = 0;
  let text = "";
  let flattened = false;
  for (const char of value) {
    if (originalLength < limit) {
      const shown = normalizePreviewChar(char);
      flattened ||= shown !== char;
      text += shown;
    }
    originalLength += 1;
  }
  return {
    text,
    truncated: originalLength > limit,
    flattened,
    originalLength,
    shownLength: Math.min(originalLength, limit),
    unit: "chars",
  };
}

function previewBuffer(value: Buffer, limit: number): CellPreview {
  const fullLength = 2 + value.length * 2;
  const visibleBytes = Math.max(0, Math.floor((limit - 2) / 2));
  const hex = value.subarray(0, visibleBytes).toString("hex");
  return {
    text: `0x${hex}`.slice(0, limit),
    truncated: fullLength > limit,
    flattened: false,
    originalLength: value.length,
    shownLength: Math.min(visibleBytes, value.length),
    unit: "bytes",
  };
}

/** The text a non-NULL, non-text, non-binary cell prints as. */
export function scalarText(value: Exclude<SqlParam, string | Buffer | null>): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return value.toString();
}

/** Whether a preview's text differs from the exact value it stands for. */
export function isCompacted(preview: CellPreview): boolean {
  return preview.truncated || preview.flattened;
}

/** Produce a bounded, single-line representation of one result cell. */
export function previewCell(value: SqlParam, limit: number, typeName?: string): CellPreview {
  if (value === null) {
    return { text: "", truncated: false, flattened: false, originalLength: 0, shownLength: 0, unit: "chars" };
  }
  if (Buffer.isBuffer(value)) {
    return isTextLobType(typeName)
      ? previewText(value.toString("utf8"), limit)
      : previewBuffer(value, limit);
  }
  if (typeof value === "string") {
    return previewText(value, limit);
  }
  return previewText(scalarText(value), limit);
}
