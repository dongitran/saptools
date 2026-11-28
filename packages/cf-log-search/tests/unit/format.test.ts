import { describe, expect, it } from "vitest";

import { formatCsv, formatJson, formatJsonCompact, formatResult, formatTable } from "../../src/format.js";

describe("formatTable", () => {
  it("renders (no rows) for an empty array", () => {
    expect(formatTable([])).toBe("(no rows)");
  });

  it("renders an aligned table with a header and separator row", () => {
    // Column widths are 2/2 (from "yy"/"22"), so a shorter cell in a row —
    // "B", "1" — pads with a trailing space to fill its column; verified
    // against cf-metrics's own real formatTable test, which documents the
    // identical padding behavior for its "COUNT"/"178" case.
    const output = formatTable([{ A: "x", B: 1 }, { A: "yy", B: 22 }]);
    expect(output).toBe("A  | B \n---+---\nx  | 1 \nyy | 22");
  });
});

describe("formatJson", () => {
  it("renders pretty-printed JSON", () => {
    expect(formatJson([{ A: 1 }])).toBe(JSON.stringify([{ A: 1 }], null, 2));
  });
});

describe("formatJsonCompact", () => {
  it("renders a bare array of one column's values when only one column exists", () => {
    expect(formatJsonCompact([{ A: 1 }, { A: 2 }])).toBe(JSON.stringify([1, 2], null, 2));
  });

  it("falls back to full JSON when more than one column exists and none is preferred", () => {
    expect(formatJsonCompact([{ A: 1, B: 2 }])).toBe(formatJson([{ A: 1, B: 2 }]));
  });
});

describe("formatCsv", () => {
  it("quotes a value containing a comma", () => {
    expect(formatCsv([{ A: "x,y" }])).toBe('A\r\n"x,y"');
  });
});

describe("formatResult", () => {
  it("dispatches to the format named by the OutputFormat value", () => {
    expect(formatResult([{ A: 1 }], "json")).toBe(formatJson([{ A: 1 }]));
    expect(formatResult([], "table")).toBe("(no rows)");
  });
});

// Log text is written by applications, not by this CLI: it can carry line breaks, colour codes and
// other terminal control sequences, and messages can be kilobytes long.
describe("control characters and long cells", () => {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(0x07);
  const CSI8 = String.fromCharCode(0x9b);

  it("keeps a table row on one line and shows its control characters as escapes", () => {
    const output = formatTable([{ MESSAGE: `first\nsecond\r\tthird ${ESC}[31mred${BEL}` }]);
    expect(output.split("\n")).toHaveLength(3);
    expect(output).toContain("first\\nsecond\\r\\tthird \\u001b[31mred\\u0007");
    expect(output).not.toContain(ESC);
  });

  it("shortens a very long table cell and marks the cut", () => {
    const output = formatTable([{ MESSAGE: "x".repeat(5_000) }]);
    const cell = output.split("\n")[2] ?? "";
    expect(cell.trimEnd()).toHaveLength(200);
    expect(cell.trimEnd().endsWith("…")).toBe(true);
  });

  it("never cuts a table cell inside a surrogate pair", () => {
    const output = formatTable([{ MESSAGE: `${"x".repeat(198)}😀😀😀` }]);
    expect(output.split("\n")[2]).toBe(`${"x".repeat(198)}😀…`);
  });

  it("escapes control characters in CSV but keeps a quoted line break", () => {
    expect(formatCsv([{ A: `a${ESC}[0mb\nc` }])).toBe('A\r\n"a\\u001b[0mb\nc"');
  });

  it("shows a bare carriage return in CSV as an escape, since it would overwrite the line on a terminal", () => {
    expect(formatCsv([{ A: "fake\rreal" }])).toBe("A\r\nfake\\rreal");
    expect(formatCsv([{ A: "first\r\nsecond" }])).toBe('A\r\n"first\r\nsecond"');
  });

  it("never cuts a table cell inside an escape", () => {
    const output = formatTable([{ MESSAGE: `${"x".repeat(197)}${ESC}[0m` }]);
    expect(output.split("\n")[2]).toBe(`${"x".repeat(197)}…`);
  });

  it("escapes C1 control characters, which JSON.stringify leaves raw", () => {
    const output = formatJson([{ A: `x${CSI8}2Jy` }]);
    expect(output).not.toContain(CSI8);
    expect(JSON.parse(output)).toEqual([{ A: `x${CSI8}2Jy` }]);
  });

  it("writes a missing value as null in JSON, so every row has the same keys", () => {
    expect(JSON.parse(formatJson([{ A: undefined, B: 1 }]))).toEqual([{ A: null, B: 1 }]);
  });

  it("escapes C1 control characters in compact JSON too", () => {
    expect(formatJsonCompact([{ A: `x${CSI8}y` }])).not.toContain(CSI8);
  });
});
