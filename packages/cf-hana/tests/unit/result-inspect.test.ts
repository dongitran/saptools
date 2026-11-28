// cspell:words İneedle ΟΔΟΣ οδοσ
import { describe, expect, it } from "vitest";

import {
  inspectJsonCell,
  readCellWindow,
  searchResultSession,
  selectResultCell,
  selectResultRow,
} from "../../src/result-inspect.js";
import type { ResultSearchMatch } from "../../src/result-inspect.js";
import type { ResultSession } from "../../src/result-store.js";
import type { SqlParam } from "../../src/types.js";

function session(): ResultSession {
  return {
    ref: "qabc12345",
    createdAt: "2026-06-25T00:00:00.000Z",
    expiresAt: "2026-06-25T01:00:00.000Z",
    ttlMinutes: 60,
    cellLimit: 128,
    directory: "/tmp/qabc12345",
    path: "/tmp/qabc12345/manifest.json",
    info: {
      selector: "eu10/neutral-org/dev/neutral-app",
      appName: "neutral-app",
      host: "hana.example.internal",
      schema: "APP_SCHEMA",
      role: "runtime",
      driver: "fake",
      credentialSource: "live",
    },
    result: {
      rows: [
        {
          ID: 1,
          CONTENT: "Alpha ready and alpha complete",
          PAYLOAD:
            '{"records":[{"details":{"name":"Alpha Item","tags":["one","two"]}}]}',
        },
        { ID: 2, CONTENT: "No match", PAYLOAD: '{"state":"closed"}' },
      ],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "CONTENT", typeName: "NCLOB" },
        { name: "PAYLOAD", typeName: "NCLOB" },
      ],
      rowCount: 2,
      statement: "select",
      truncated: false,
      elapsedMs: 4,
    },
  };
}

describe("saved result inspection", () => {
  it("selects one-based rows and exact column names", () => {
    expect(selectResultRow(session(), 1)).toMatchObject({ ID: 1 });
    expect(selectResultCell(session(), 1, "CONTENT")).toMatchObject({
      column: "CONTENT",
      typeName: "NCLOB",
      value: "Alpha ready and alpha complete",
    });
    expect(() => selectResultRow(session(), 0)).toThrow("--row must be a positive safe integer; received 0");
    expect(() => selectResultCell(session(), 1, "content")).toThrow(/column/);
  });

  it("reads text ranges using Unicode code-point offsets", () => {
    const window = readCellWindow("A😀BCDEF", 2, 3);

    expect(window).toEqual({
      type: "text",
      originalLength: 7,
      offset: 2,
      value: "BCD",
    });
  });

  it("reads Buffer ranges using byte offsets", () => {
    const window = readCellWindow(Buffer.from([0, 1, 2, 3]), 1, 2);

    expect(window).toEqual({
      type: "binary",
      originalLength: 4,
      offset: 1,
      value: "0x0102",
    });
  });

  it("reads text LOB buffers using text ranges", () => {
    const window = readCellWindow(Buffer.from("Example log entry", "utf8"), 8, 3, "NCLOB");

    expect(window).toEqual({
      type: "text",
      originalLength: 17,
      offset: 8,
      value: "log",
    });
  });

  it("searches decoded text LOB buffers", () => {
    const lobSession: ResultSession = {
      ...session(),
      result: {
        ...session().result,
        rows: [{ ID: 1, CONTENT: Buffer.from("Example log entry", "utf8") }],
        columns: [
          { name: "ID", typeName: "INTEGER" },
          { name: "CONTENT", typeName: "NCLOB" },
        ],
        rowCount: 1,
      },
    };

    expect(searchResultSession(lobSession, "log", { limit: 10 })).toEqual([
      expect.objectContaining({
        row: 1,
        column: "CONTENT",
        offset: 8,
        preview: "Example log entry",
      }),
    ]);
  });

  it("resolves an RFC 6901 JSON Pointer", () => {
    const rows = inspectJsonCell(
      selectResultCell(session(), 1, "PAYLOAD").value,
      "/records/0/details",
      128,
    );

    expect(rows).toEqual([
      { path: "/records/0/details/name", type: "string", value: "Alpha Item" },
      { path: "/records/0/details/tags", type: "array", value: "items=2" },
    ]);
  });

  it("resolves a JSON Pointer inside a text LOB buffer", () => {
    const value = Buffer.from('{"service":"core","context":{"tenant":"t-1"}}', "utf8");

    expect(inspectJsonCell(value, "/context", 128, "NCLOB")).toEqual([
      { path: "/context/tenant", type: "string", value: "t-1" },
    ]);
    expect(inspectJsonCell(value, "/service", 128, "CLOB")).toEqual([
      { path: "/service", type: "string", value: "core" },
    ]);
  });

  it("reports a JSON member once when both its key and its value match", () => {
    const base = session();
    const matches = searchResultSession(
      {
        ...base,
        result: {
          ...base.result,
          rows: [{ PAYLOAD: '{"event":"orders/event/created","other":"x"}' }],
          columns: [{ name: "PAYLOAD", typeName: "NVARCHAR" }],
          rowCount: 1,
        },
      },
      "event",
      { limit: 10 },
    );

    expect(matches).toEqual([
      { row: 1, column: "PAYLOAD", path: "/event", preview: "orders/event/created" },
    ]);
  });

  it("keeps RFC 6901 meaning for '/' and explains how to address the whole document", () => {
    expect(inspectJsonCell('{"":"empty key"}', "/", 128)).toEqual([
      { path: "/", type: "string", value: "empty key" },
    ]);
    expect(() => inspectJsonCell('{"a":1}', "/", 128)).toThrow(
      'JSON Pointer path "/" not found; "/" names the member with an empty key - use an empty --path "" for the whole document',
    );
  });

  it("still refuses a JSON Pointer into a binary buffer", () => {
    expect(() => inspectJsonCell(Buffer.from('{"a":1}', "utf8"), "/a", 128, "BLOB")).toThrow(
      "JSON Pointer requires a text cell",
    );
  });

  it("supports escaped JSON Pointer tokens", () => {
    const rows = inspectJsonCell('{"a/b":{"m~n":"value"}}', "/a~1b/m~0n", 128);

    expect(rows).toEqual([{ path: "/a~1b/m~0n", type: "string", value: "value" }]);
  });

  it("searches text and JSON keys or values case-insensitively", () => {
    const matches = searchResultSession(session(), "ALPHA", { limit: 10 });

    expect(matches).toEqual([
      expect.objectContaining({ row: 1, column: "CONTENT", offset: 0, path: "" }),
      expect.objectContaining({ row: 1, column: "CONTENT", offset: 16, path: "" }),
      expect.objectContaining({
        row: 1,
        column: "PAYLOAD",
        path: "/records/0/details/name",
      }),
    ]);
  });

  it("narrows searches and enforces the match limit", () => {
    const matches = searchResultSession(session(), "alpha", {
      row: 1,
      column: "CONTENT",
      limit: 1,
    });

    expect(matches).toHaveLength(1);
    expect(matches[0]?.column).toBe("CONTENT");
  });

  it("bounds search previews with the requested length", () => {
    const matches = searchResultSession(session(), "ready", {
      limit: 1,
      previewLength: 5,
    });

    expect(matches[0]?.preview).toBe("Alpha");
  });
});

function oneCellSession(value: SqlParam, typeName = "NCLOB", column = "TEXT"): ResultSession {
  const base = session();
  return {
    ...base,
    result: {
      ...base.result,
      rows: [Object.fromEntries([[column, value]])],
      columns: [{ name: column, typeName }],
      rowCount: 1,
    },
  };
}

function offsetsOf(found: readonly ResultSearchMatch[]): readonly (number | undefined)[] {
  return found.map((match) => match.offset);
}

describe("search offsets are the code-point offsets result show --offset takes", () => {
  it("counts a character outside the BMP once, as show does", () => {
    const text = `${"😀".repeat(20)}needle`;

    const [match] = searchResultSession(oneCellSession(text), "needle", { limit: 10 });

    expect(match?.offset).toBe(20);
    expect(readCellWindow(text, match?.offset ?? -1, 6).value).toBe("needle");
  });

  it("does not shift an offset where lower-casing lengthens the text", () => {
    // "İ".toLowerCase() is two code units, so offsets taken in a lower-cased copy run long.
    const text = "İİİİneedle";

    const [match] = searchResultSession(oneCellSession(text), "NEEDLE", { limit: 10 });

    expect(match?.offset).toBe(4);
    expect(readCellWindow(text, match?.offset ?? -1, 6).value).toBe("needle");
  });

  it("decodes a text LOB before counting", () => {
    const text = `${"😀".repeat(1000)}END`;

    const [match] = searchResultSession(oneCellSession(Buffer.from(text, "utf8")), "end", { limit: 10 });

    expect(match?.offset).toBe(1000);
    expect(readCellWindow(Buffer.from(text, "utf8"), 1000, 3, "NCLOB").value).toBe("END");
  });

  it("reports the code-point offset on a 0.8 MB emoji NCLOB, where the UTF-16 offset is twice as far", () => {
    const text = `${"😀".repeat(204_850)}-END`;
    const lob = Buffer.from(text, "utf8");

    const [match] = searchResultSession(oneCellSession(lob), "END", { limit: 10 });

    expect(text.indexOf("END")).toBe(409_701);
    expect(match?.offset).toBe(204_851);
    expect(readCellWindow(lob, 204_851, 3, "NCLOB").value).toBe("END");
    expect(match?.preview).toBe(`${"😀".repeat(31)}-END`);
  });

  it("reports every match in order, with surrogate pairs and lone surrogates between them", () => {
    expect(offsetsOf(searchResultSession(oneCellSession("😀a😀a\uD800a"), "A", { limit: 10 }))).toEqual([1, 3, 5]);
  });

  it("previews the text around the match, not around its UTF-16 index", () => {
    const text = `${"😀".repeat(40)}needle${"x".repeat(10)}`;

    const [match] = searchResultSession(oneCellSession(text), "needle", { limit: 10 });

    expect(match?.preview).toBe(`${"😀".repeat(32)}needle${"x".repeat(10)}`);
  });

  it("bounds a preview in code points and shows line breaks as spaces", () => {
    const [match] = searchResultSession(oneCellSession("😀😀\nneedle"), "needle", { limit: 10, previewLength: 4 });

    expect(match?.preview).toBe("😀😀 n");
  });

  it("matches case-insensitively by Unicode case folding", () => {
    expect(offsetsOf(searchResultSession(oneCellSession("ΟΔΟΣ ΟΔΟΣ"), "οδοσ", { limit: 10 }))).toEqual([0, 5]);
    expect(offsetsOf(searchResultSession(oneCellSession("xx NEEDLE"), "needle", { limit: 10 }))).toEqual([3]);
  });

  it("matches the search text literally, regular-expression characters included", () => {
    expect(offsetsOf(searchResultSession(oneCellSession("abc a.c"), "a.c", { limit: 10 }))).toEqual([4]);
    expect(offsetsOf(searchResultSession(oneCellSession("f(x) [y] {z} a|b \\d $^*+?/"), "(x) [y] {z} a|b \\d $^*+?/", { limit: 10 }))).toEqual([1]);
  });
});

describe("search covers every printed cell type except binary", () => {
  function scalarSession(): ResultSession {
    const base = session();
    return {
      ...base,
      result: {
        ...base.result,
        rows: [
          {
            ID: 42,
            ACTIVE: true,
            AMOUNT: "123.4500",
            DAY: "2026-01-02",
            WHEN: new Date("2026-01-02T03:04:05.000Z"),
            DATA: Buffer.from("42 true", "utf8"),
            EMPTY: null,
          },
        ],
        columns: [
          { name: "ID", typeName: "INTEGER" },
          { name: "ACTIVE", typeName: "BOOLEAN" },
          { name: "AMOUNT", typeName: "DECIMAL" },
          { name: "DAY", typeName: "DATE" },
          { name: "WHEN", typeName: "TIMESTAMP" },
          { name: "DATA", typeName: "BLOB" },
          { name: "EMPTY", typeName: "NVARCHAR" },
        ],
        rowCount: 1,
      },
    };
  }

  it("searches INTEGER, BOOLEAN, and timestamp cells as the text they print", () => {
    expect(searchResultSession(scalarSession(), "42", { limit: 10 })).toEqual([
      { row: 1, column: "ID", offset: 0, path: "", preview: "42" },
    ]);
    expect(searchResultSession(scalarSession(), "TRUE", { limit: 10 })).toEqual([
      { row: 1, column: "ACTIVE", offset: 0, path: "", preview: "true" },
    ]);
    expect(searchResultSession(scalarSession(), "03:04", { limit: 10 })).toEqual([
      { row: 1, column: "WHEN", offset: 11, path: "", preview: "2026-01-02T03:04:05.000Z" },
    ]);
  });

  it("still searches DECIMAL and DATE text", () => {
    expect(searchResultSession(scalarSession(), "4500", { limit: 10 })).toEqual([
      expect.objectContaining({ column: "AMOUNT", offset: 4 }),
    ]);
    expect(searchResultSession(scalarSession(), "01-02", { limit: 10 })).toEqual([
      expect.objectContaining({ column: "DAY", offset: 5 }),
      expect.objectContaining({ column: "WHEN", offset: 5 }),
    ]);
  });

  it("never reads a column the row lacks as an inherited member", () => {
    const base = session();
    const sparse: ResultSession = {
      ...base,
      result: { ...base.result, rows: [{}], columns: [{ name: "constructor", typeName: "NVARCHAR" }], rowCount: 1 },
    };

    expect(searchResultSession(sparse, "native", { limit: 10 })).toEqual([]);
    expect(selectResultCell(sparse, 1, "constructor").value).toBeNull();
  });

  it("reads a column aliased __proto__ from the row itself", () => {
    expect(selectResultCell(oneCellSession(7, "INTEGER", "__proto__"), 1, "__proto__").value).toBe(7);
    expect(searchResultSession(oneCellSession(7, "INTEGER", "__proto__"), "7", { limit: 10 })).toEqual([
      expect.objectContaining({ column: "__proto__", offset: 0 }),
    ]);
  });
});

describe("JSON Pointer resolution", () => {
  const document = JSON.stringify({ a: 1, arr: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20] });

  it.each(["/constructor", "/toString", "/__proto__", "/hasOwnProperty", "/a/constructor"])(
    "reports inherited member %s as not found",
    (pointer) => {
      expect(() => inspectJsonCell(document, pointer, 128)).toThrow(`JSON Pointer path "${pointer}" not found`);
    },
  );

  it("resolves a member really named __proto__", () => {
    expect(inspectJsonCell('{"__proto__":{"x":1}}', "/__proto__", 128)).toEqual([
      { path: "/__proto__/x", type: "number", value: "1" },
    ]);
  });

  it.each(["/arr/", "/arr/0x1", "/arr/01", "/arr/1e0", "/arr/ 1", "/arr/1 ", "/arr/-1", "/arr/-", "/arr/1.0", "/arr/+1", "/arr/11", "/arr/length"])(
    "reports %s as not found, since RFC 6901 indexes are 0 or digits without a leading zero",
    (pointer) => {
      expect(() => inspectJsonCell(document, pointer, 128)).toThrow(`JSON Pointer path "${pointer}" not found`);
    },
  );

  it.each([
    ["/arr/0", "10"],
    ["/arr/1", "11"],
    ["/arr/10", "20"],
  ])("resolves array index %s", (pointer, value) => {
    expect(inspectJsonCell(document, pointer, 128)).toEqual([{ path: pointer, type: "number", value }]);
  });
});

describe("errors name the option the value came from", () => {
  it.each([
    ["--row", () => selectResultRow(session(), 0), "--row must be a positive safe integer; received 0"],
    ["--row", () => selectResultRow(session(), 1.5), "--row must be a positive safe integer; received 1.5"],
    ["--offset", () => readCellWindow("abc", -1, 1), "--offset must be a non-negative safe integer; received -1"],
    ["--length", () => readCellWindow("abc", 0, 0), "--length must be a positive safe integer; received 0"],
    ["--limit", () => searchResultSession(session(), "alpha", { limit: 0 }), "--limit must be a positive safe integer; received 0"],
    [
      "--length",
      () => searchResultSession(session(), "alpha", { limit: 1, previewLength: -2 }),
      "--length must be a positive safe integer; received -2",
    ],
  ])("names %s", (_option, call, message) => {
    expect(call).toThrow(message);
  });

  it("says which rows --row can take", () => {
    expect(() => selectResultRow(session(), 3)).toThrow("Saved result row 3 not found; --row takes 1 to 2");
    expect(() => selectResultRow(oneCellSession("x"), 2)).toThrow("Saved result row 2 not found; --row takes 1");
    const empty: ResultSession = { ...session(), result: { ...session().result, rows: [], rowCount: 0 } };
    expect(() => selectResultRow(empty, 1)).toThrow("Saved result row 1 not found; the saved result has no rows");
  });

  it("says which columns --column can take, and that the name is case-sensitive", () => {
    expect(() => selectResultCell(session(), 1, "content")).toThrow(
      'Saved result column "content" not found; --column is case-sensitive and takes one of: ID, CONTENT, PAYLOAD',
    );
  });

  it("names at most ten columns", () => {
    const base = session();
    const names = Array.from({ length: 12 }, (_, index) => `C${String(index + 1)}`);
    const wide: ResultSession = {
      ...base,
      result: { ...base.result, rows: [{}], columns: names.map((name) => ({ name, typeName: "NVARCHAR" })), rowCount: 1 },
    };

    expect(() => selectResultCell(wide, 1, "c1")).toThrow(
      "takes one of: C1, C2, C3, C4, C5, C6, C7, C8, C9, C10, and 2 more",
    );
  });

  it("searches one column of a result with no rows without asking for a row", () => {
    const empty: ResultSession = { ...session(), result: { ...session().result, rows: [], rowCount: 0 } };

    expect(searchResultSession(empty, "alpha", { limit: 10, column: "CONTENT" })).toEqual([]);
    expect(() => searchResultSession(empty, "alpha", { limit: 10, column: "content" })).toThrow(
      'Saved result column "content" not found; --column is case-sensitive and takes one of: ID, CONTENT, PAYLOAD',
    );
  });

  it("names --path when the pointer itself is malformed", () => {
    expect(() => inspectJsonCell('{"a":1}', "a", 128)).toThrow(
      '--path must be a JSON Pointer that is empty or starts with "/"; received "a"',
    );
    expect(() => inspectJsonCell('{"a":1}', "/a~2", 128)).toThrow(
      '--path "/a~2" is not a valid JSON Pointer: "~" must be followed by "0" or "1"',
    );
  });
});

describe("JSON values the path view shortens", () => {
  it("carries the preview of a string value it cut or flattened", () => {
    const [row] = inspectJsonCell(JSON.stringify({ long: "x".repeat(300) }), "/long", 128);

    expect(row).toMatchObject({ path: "/long", type: "string", value: "x".repeat(128) });
    expect(row?.compacted).toMatchObject({ truncated: true, shownLength: 128, originalLength: 300, unit: "chars" });
  });

  it("marks only the members whose text is not exact", () => {
    const rows = inspectJsonCell(JSON.stringify({ a: "x\ny", b: 1, c: "short" }), "", 128);

    expect(rows.map((row) => [row.path, row.compacted?.flattened])).toEqual([
      ["/a", true],
      ["/b", undefined],
      ["/c", undefined],
    ]);
  });
});
