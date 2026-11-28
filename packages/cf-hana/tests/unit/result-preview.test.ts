import { describe, expect, it } from "vitest";

import { previewCell } from "../../src/result-preview.js";

describe("result cell preview", () => {
  it("keeps values at the limit unchanged", () => {
    const preview = previewCell("a".repeat(128), 128);

    expect(preview).toEqual({
      text: "a".repeat(128),
      truncated: false,
      flattened: false,
      originalLength: 128,
      shownLength: 128,
      unit: "chars",
    });
  });

  it("returns only the first 128 characters from a large text cell", () => {
    const preview = previewCell("x".repeat(1_000_000), 128);

    expect(preview.text).toBe("x".repeat(128));
    expect(preview.truncated).toBe(true);
    expect(preview.originalLength).toBe(1_000_000);
    expect(preview.shownLength).toBe(128);
  });

  it("does not split Unicode code points", () => {
    const preview = previewCell("A😀BC", 2);

    expect(preview.text).toBe("A😀");
    expect(preview.originalLength).toBe(4);
    expect(preview.shownLength).toBe(2);
  });

  it("normalizes control whitespace after selecting the prefix", () => {
    const preview = previewCell("line one\nline two\tend", 18);

    expect(preview.text).toBe("line one line two ");
    expect(preview.truncated).toBe(true);
  });

  it("reports that it replaced a line break or tab, so the text is not the exact value", () => {
    expect(previewCell("a\r\nb", 10)).toMatchObject({ text: "a  b", truncated: false, flattened: true });
    expect(previewCell("a\tb", 10)).toMatchObject({ text: "a b", truncated: false, flattened: true });
    expect(previewCell(Buffer.from("x\ny", "utf8"), 10, "NCLOB")).toMatchObject({ text: "x y", flattened: true });
  });

  it("does not report a line break it cut off rather than showed", () => {
    expect(previewCell("abc\n", 3)).toMatchObject({ text: "abc", truncated: true, flattened: false });
    expect(previewCell("plain", 10).flattened).toBe(false);
  });

  it("converts only the Buffer bytes that fit the visible limit", () => {
    const preview = previewCell(Buffer.alloc(1_000_000, 0xab), 10);

    expect(preview).toEqual({
      text: "0xabababab",
      truncated: true,
      flattened: false,
      originalLength: 1_000_000,
      shownLength: 4,
      unit: "bytes",
    });
  });

  it("counts the bytes a cut binary preview shows, even when the limit leaves room for none", () => {
    expect(previewCell(Buffer.from([0, 0xed, 1]), 5)).toMatchObject({ text: "0x00", shownLength: 1, originalLength: 3 });
    expect(previewCell(Buffer.from([1, 2]), 1)).toMatchObject({ text: "0", shownLength: 0, truncated: true });
    expect(previewCell(Buffer.from([1, 2]), 6)).toMatchObject({ text: "0x0102", shownLength: 2, truncated: false });
  });

  it("previews NULL as an empty, exact value", () => {
    expect(previewCell(null, 5)).toEqual({
      text: "",
      truncated: false,
      flattened: false,
      originalLength: 0,
      shownLength: 0,
      unit: "chars",
    });
  });
});
