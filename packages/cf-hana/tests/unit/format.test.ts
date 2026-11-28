import { describe, expect, it } from "vitest";

import {
  formatCompactCsv,
  formatCsv,
  formatJson,
  formatResult,
  formatTable,
} from "../../src/format.js";
import type { QueryResult, QueryRow } from "../../src/types.js";

function selectResult(): QueryResult {
  return {
    rows: [
      { ID: 1, NAME: "Alice" },
      { ID: 2, NAME: "Bob" },
    ],
    columns: [
      { name: "ID", typeName: "INTEGER" },
      { name: "NAME", typeName: "NVARCHAR" },
    ],
    rowCount: 2,
    statement: "select",
    truncated: false,
    elapsedMs: 4,
  };
}

function dmlResult(): QueryResult {
  return {
    rows: [],
    columns: [],
    rowCount: 3,
    statement: "dml",
    truncated: false,
    elapsedMs: 1,
  };
}

describe("formatTable", () => {
  it("renders headers, a separator and aligned rows", () => {
    const text = formatTable(selectResult());
    const lines = text.split("\n");
    expect(lines[0]).toContain("ID");
    expect(lines[0]).toContain("NAME");
    expect(lines[1]).toMatch(/^-+\+-+$/);
    expect(text).toContain("Alice");
    expect(text).toContain("Bob");
  });

  it("reports affected rows when there are no columns", () => {
    expect(formatTable(dmlResult())).toBe("(3 row(s) affected)");
  });

  it("renders dates, buffers, booleans and nulls", () => {
    const result: QueryResult = {
      rows: [
        {
          WHEN: new Date("2026-05-22T00:00:00.000Z"),
          BLOB: Buffer.from([1]),
          FLAG: true,
          GAP: null,
        },
      ],
      columns: [
        { name: "WHEN", typeName: "TIMESTAMP" },
        { name: "BLOB", typeName: "BLOB" },
        { name: "FLAG", typeName: "BOOLEAN" },
        { name: "GAP", typeName: "NVARCHAR" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };
    const text = formatTable(result);
    expect(text).toContain("2026-05-22T00:00:00.000Z");
    expect(text).toContain("0x01");
    expect(text).toContain("true");
    expect(text).toContain("NULL");
  });
});

describe("formatJson", () => {
  it("serializes rows as JSON", () => {
    const parsed: unknown = JSON.parse(formatJson(selectResult()));
    expect(parsed).toEqual([
      { ID: 1, NAME: "Alice" },
      { ID: 2, NAME: "Bob" },
    ]);
  });

  it("serializes dates, buffers and null cells", () => {
    const result: QueryResult = {
      rows: [{ WHEN: new Date("2026-05-22T00:00:00.000Z"), BLOB: Buffer.from([1, 255]), GAP: null }],
      columns: [
        { name: "WHEN", typeName: "TIMESTAMP" },
        { name: "BLOB", typeName: "BLOB" },
        { name: "GAP", typeName: "NVARCHAR" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };
    expect(JSON.parse(formatJson(result))).toEqual([
      { WHEN: "2026-05-22T00:00:00.000Z", BLOB: "0x01ff", GAP: null },
    ]);
  });
});

describe("formatCsv", () => {
  it("renders RFC 4180 rows", () => {
    expect(formatCsv(selectResult())).toBe("ID,NAME\r\n1,Alice\r\n2,Bob");
  });

  it("quotes values containing commas, quotes or newlines", () => {
    const result: QueryResult = {
      rows: [{ TEXT: 'a,"b"' }],
      columns: [{ name: "TEXT", typeName: "NVARCHAR" }],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };
    expect(formatCsv(result)).toBe('TEXT\r\n"a,""b"""');
  });
});

describe("a single-column row whose value is NULL or empty", () => {
  const status: QueryResult = {
    rows: [{ STATUS: null }, { STATUS: "processing" }, { STATUS: "" }],
    columns: [{ name: "STATUS", typeName: "NVARCHAR" }],
    rowCount: 3,
    statement: "select",
    truncated: false,
    elapsedMs: 0,
  };

  it("is written as an empty quoted field, so CSV readers keep the row", () => {
    expect(formatCsv(status)).toBe('STATUS\r\n""\r\nprocessing\r\n""');
    expect(formatCompactCsv(status, 128).text).toBe('STATUS\r\n""\r\nprocessing\r\n""');
  });

  it("leaves empty fields of wider rows unquoted", () => {
    const wide: QueryResult = {
      ...status,
      rows: [{ A: null, B: "" }],
      columns: [
        { name: "A", typeName: "NVARCHAR" },
        { name: "B", typeName: "NVARCHAR" },
      ],
      rowCount: 1,
    };
    expect(formatCsv(wide)).toBe("A,B\r\n,");
    expect(formatCompactCsv(wide, 128).text).toBe("A,B\r\n,");
  });
});

describe("formatCompactCsv", () => {
  it("bounds every data cell and reports the truncated-cell count", () => {
    const result: QueryResult = {
      rows: [{ ID: 1, CONTENT: "x".repeat(200) }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "CONTENT", typeName: "NCLOB" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };

    const compact = formatCompactCsv(result, 128);

    expect(compact.text).toBe(`ID,CONTENT\r\n1,${"x".repeat(128)}`);
    expect(compact.truncatedCells).toBe(1);
  });

  it("renders text LOB buffers as text and binary buffers as hex", () => {
    const result: QueryResult = {
      rows: [
        {
          NCLOB_VALUE: Buffer.from("hello", "utf8"),
          CLOB_VALUE: Buffer.from("hello", "utf8"),
          BLOB_VALUE: Buffer.from([0, 1, 2, 255]),
          UNKNOWN_VALUE: Buffer.from("hello", "utf8"),
        },
      ],
      columns: [
        { name: "NCLOB_VALUE", typeName: "NCLOB" },
        { name: "CLOB_VALUE", typeName: "CLOB" },
        { name: "BLOB_VALUE", typeName: "BLOB" },
        { name: "UNKNOWN_VALUE", typeName: "TYPE_999" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };

    expect(formatCompactCsv(result, 128).text).toBe(
      "NCLOB_VALUE,CLOB_VALUE,BLOB_VALUE,UNKNOWN_VALUE\r\nhello,hello,0x000102ff,0x68656c6c6f",
    );
  });

  it("truncates text LOB buffers after decoding", () => {
    const result: QueryResult = {
      rows: [{ CONTENT: Buffer.from("hello", "utf8") }],
      columns: [{ name: "CONTENT", typeName: "NCLOB" }],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };

    const compact = formatCompactCsv(result, 3);

    expect(compact.text).toBe("CONTENT\r\nhel");
    expect(compact.truncatedCells).toBe(1);
  });

  it("keeps CSV escaping after previewing a value", () => {
    const result: QueryResult = {
      rows: [{ CONTENT: 'a,"b"' }],
      columns: [{ name: "CONTENT", typeName: "NVARCHAR" }],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };

    expect(formatCompactCsv(result, 128).text).toBe('CONTENT\r\n"a,""b"""');
  });
});

function singleRowResult(row: QueryRow, names: readonly string[]): QueryResult {
  return {
    rows: [row],
    columns: names.map((name) => ({ name, typeName: "INTEGER" })),
    rowCount: 1,
    statement: "select",
    truncated: false,
    elapsedMs: 0,
  };
}

describe("column names that are also Object.prototype members", () => {
  // How the driver builds a row: every column is an own property, `__proto__` included.
  const protoRow = Object.fromEntries([["__proto__", 1], ["B", 2]]);

  it("keeps a column aliased __proto__ in JSON and json-compact output", () => {
    const result = singleRowResult(protoRow, ["__proto__", "B"]);

    expect(formatJson(result)).toBe('[\n  {\n    "__proto__": 1,\n    "B": 2\n  }\n]');
    expect(formatResult(result, "json-compact")).toBe(formatJson(result));
    expect(formatResult(singleRowResult(protoRow, ["__proto__"]), "json-compact")).toBe("[\n  1\n]");
  });

  it("prints a column the row does not hold as NULL, never as an inherited member", () => {
    const result = singleRowResult({ B: 2 }, ["__proto__", "constructor", "B"]);

    expect(formatCsv(result)).toBe("__proto__,constructor,B\r\n,,2");
    expect(formatCompactCsv(result, 128).text).toBe("__proto__,constructor,B\r\n,,2");
    expect(formatTable(result)).toContain("NULL      | NULL        | 2");
    expect(formatJson(result)).toBe('[\n  {\n    "__proto__": null,\n    "constructor": null,\n    "B": 2\n  }\n]');
  });
});

describe("JSON key order", () => {
  const result: QueryResult = {
    rows: [{ A: "a", "2": 2, "1": 1, Z: "z" }],
    columns: [
      { name: "A", typeName: "NVARCHAR" },
      { name: "2", typeName: "INTEGER" },
      { name: "1", typeName: "INTEGER" },
      { name: "Z", typeName: "NVARCHAR" },
    ],
    rowCount: 1,
    statement: "select",
    truncated: false,
    elapsedMs: 0,
  };

  it("writes row members in column order, even integer-like names an object would sort first", () => {
    expect(formatJson(result)).toBe('[\n  {\n    "A": "a",\n    "2": 2,\n    "1": 1,\n    "Z": "z"\n  }\n]');
    expect(formatResult(result, "json-compact")).toBe(formatJson(result));
  });

  it("keeps the exact layout JSON.stringify gives ordinary rows", () => {
    expect(formatJson(selectResult())).toBe(
      JSON.stringify([{ ID: 1, NAME: "Alice" }, { ID: 2, NAME: "Bob" }], null, 2),
    );
    expect(formatJson({ ...selectResult(), rows: [], rowCount: 0 })).toBe("[]");
    expect(formatJson(dmlResult())).toBe("[]");
  });

  it("writes a repeated column name once, and keeps members the columns do not list", () => {
    const repeated: QueryResult = {
      ...result,
      rows: [{ ID: 7, EXTRA: "kept" }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "ID", typeName: "INTEGER" },
      ],
    };

    expect(formatJson(repeated)).toBe('[\n  {\n    "ID": 7,\n    "EXTRA": "kept"\n  }\n]');
  });

  it("escapes column names and values as JSON", () => {
    const quoted = singleRowResult({ 'a"b\n': "x\ty" }, ['a"b\n']);

    expect(JSON.parse(formatJson(quoted))).toEqual([{ 'a"b\n': "x\ty" }]);
  });
});

describe("formatCompactCsv compaction report", () => {
  it("counts a cell whose line breaks or tabs it printed as spaces, since its text is not the exact value", () => {
    const result: QueryResult = {
      rows: [{ ID: 1, NOTE: "line one\nline two" }, { ID: 2, NOTE: "tab\there" }, { ID: 3, NOTE: "plain" }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "NOTE", typeName: "NVARCHAR" },
      ],
      rowCount: 3,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };

    const compact = formatCompactCsv(result, 128);

    expect(compact.text).toBe("ID,NOTE\r\n1,line one line two\r\n2,tab here\r\n3,plain");
    expect(compact.truncatedCells).toBe(2);
    expect(compact.compactedCells.map((cell) => [cell.row, cell.column, cell.preview.flattened])).toEqual([
      [1, "NOTE", true],
      [2, "NOTE", true],
    ]);
  });

  it("names each cut cell with its row, column, and how much of it was shown", () => {
    const result: QueryResult = {
      rows: [{ ID: 1, BLOB: Buffer.from([0, 0xed, 1]), TEXT: "x".repeat(10) }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "BLOB", typeName: "BLOB" },
        { name: "TEXT", typeName: "NVARCHAR" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 0,
    };

    const compact = formatCompactCsv(result, 5);

    expect(compact.truncatedCells).toBe(2);
    expect(compact.compactedCells).toEqual([
      expect.objectContaining({ row: 1, column: "BLOB", preview: expect.objectContaining({ shownLength: 1, originalLength: 3, unit: "bytes" }) }),
      expect.objectContaining({ row: 1, column: "TEXT", preview: expect.objectContaining({ shownLength: 5, originalLength: 10, unit: "chars" }) }),
    ]);
  });
});

describe("formatResult", () => {
  it("dispatches on the requested format", () => {
    const result = selectResult();
    expect(formatResult(result, "table")).toBe(formatTable(result));
    expect(formatResult(result, "json")).toBe(formatJson(result));
    expect(formatResult(result, "csv")).toBe(formatCsv(result));
  });

  it("flattens one-column and preferred-column JSON compact results", () => {
    const result = selectResult();
    const oneColumn: QueryResult = {
      ...result,
      rows: result.rows.map((row) => ({ NAME: row["NAME"] ?? null })),
      columns: [{ name: "NAME", typeName: "NVARCHAR" }],
    };

    expect(JSON.parse(formatResult(oneColumn, "json-compact"))).toEqual(["Alice", "Bob"]);
    expect(JSON.parse(formatResult(result, "json-compact", "NAME"))).toEqual([
      "Alice",
      "Bob",
    ]);
  });

  it("falls back to row objects for multi-column JSON compact results", () => {
    expect(JSON.parse(formatResult(selectResult(), "json-compact"))).toEqual([
      { ID: 1, NAME: "Alice" },
      { ID: 2, NAME: "Bob" },
    ]);
  });
});
