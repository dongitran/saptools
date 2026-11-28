import { describe, expect, it } from "vitest";

import { CURATED_FIELDS } from "../../src/curated-fields.js";

describe("CURATED_FIELDS", () => {
  it("includes @timestamp marked as the only safe time field", () => {
    const entry = CURATED_FIELDS.find((field) => field.field === "@timestamp");
    expect(entry).toBeDefined();
    expect(entry?.notes).toMatch(/only safe time field/);
  });

  it("flags trace_id's dual meaning explicitly", () => {
    const entry = CURATED_FIELDS.find((field) => field.field === "trace_id");
    expect(entry?.notes).toMatch(/RTR/);
    expect(entry?.notes).toMatch(/resolveTraceId/);
  });

  it("has no duplicate field names", () => {
    const names = CURATED_FIELDS.map((field) => field.field);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(["source_type", "span_id", "method"])("lists %s as text with a .keyword sub-field, as the live mapping has it", (name) => {
    expect(CURATED_FIELDS.find((field) => field.field === name)?.type).toBe("text (+.keyword)");
  });

  it("keeps every note within a table cell, so the default table never cuts one", () => {
    // A table cuts a longer cell, and a cut note loses its last advice.
    for (const field of CURATED_FIELDS) {
      expect([...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(field.notes)].length, field.field).toBeLessThanOrEqual(200);
    }
  });

  it("names the platform source types a window can hold", () => {
    const notes = CURATED_FIELDS.find((field) => field.field === "source_type")?.notes ?? "";
    for (const sourceType of ["RTR", "APP/PROC/WEB", "CELL", "CELL/SSHD", "SSH", "PROXY", "STG", "API"]) {
      expect(notes).toContain(sourceType);
    }
  });
});

