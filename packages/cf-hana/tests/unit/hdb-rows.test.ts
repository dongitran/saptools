// cspell:words CESU chào
import { describe, expect, it } from "vitest";

import { cesu8ToUtf8, shapeArrayRows, uniqueColumnNames } from "../../src/driver/hdb-rows.js";

// U+1F600 as HANA sends it inside NCLOB data: CESU-8 encodes each UTF-16
// surrogate as its own 3-byte sequence instead of one 4-byte UTF-8 sequence.
const CESU8_GRINNING_FACE = Buffer.from([0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80]);

describe("cesu8ToUtf8", () => {
  it("rewrites a CESU-8 surrogate pair as one 4-byte UTF-8 sequence", () => {
    const converted = cesu8ToUtf8(Buffer.concat([Buffer.from("a"), CESU8_GRINNING_FACE, Buffer.from("b")]));

    expect(converted.toString("utf8")).toBe("a\u{1F600}b");
  });

  it("rewrites every pair in the buffer", () => {
    const converted = cesu8ToUtf8(Buffer.concat([CESU8_GRINNING_FACE, Buffer.from(" "), CESU8_GRINNING_FACE]));

    expect(converted.toString("utf8")).toBe("\u{1F600} \u{1F600}");
  });

  it("keeps text without surrogate pairs byte for byte, including other 0xED characters", () => {
    const text = Buffer.from("plain, chào, 한국 \u{1F600}", "utf8");

    expect(cesu8ToUtf8(text)).toEqual(text);
  });

  it("keeps a lone or truncated surrogate sequence unchanged", () => {
    const lone = Buffer.from([0x61, 0xed, 0xa0, 0xbd, 0x62]);
    const truncated = Buffer.from([0xed, 0xa0, 0xbd, 0xed, 0xb8]);

    expect(cesu8ToUtf8(lone)).toEqual(lone);
    expect(cesu8ToUtf8(truncated)).toEqual(truncated);
  });
});

describe("uniqueColumnNames", () => {
  it("keeps names that are already unique", () => {
    expect(uniqueColumnNames(["ID", "NAME"])).toEqual(["ID", "NAME"]);
  });

  it("numbers later duplicates from 2 and keeps the first occurrence", () => {
    expect(uniqueColumnNames(["ID", "ID", "ID"])).toEqual(["ID", "ID_2", "ID_3"]);
  });

  it("never reuses a name that a real column already has", () => {
    expect(uniqueColumnNames(["ID", "ID", "ID_2"])).toEqual(["ID", "ID_3", "ID_2"]);
    expect(uniqueColumnNames(["ID_2", "ID", "ID"])).toEqual(["ID_2", "ID", "ID_3"]);
  });

  it("treats names that differ only in case as different columns", () => {
    expect(uniqueColumnNames(["id", "ID"])).toEqual(["id", "ID"]);
  });
});

describe("shapeArrayRows", () => {
  it("keeps every value of same-named columns under unique keys", () => {
    const shaped = shapeArrayRows(
      [
        { name: "ID", typeName: "NVARCHAR" },
        { name: "ID", typeName: "NVARCHAR" },
      ],
      [
        ["a-1", "b-1"],
        ["a-2", "b-2"],
      ],
    );

    expect(shaped.columns).toEqual([
      { name: "ID", typeName: "NVARCHAR" },
      { name: "ID_2", typeName: "NVARCHAR", sourceName: "ID" },
    ]);
    expect(shaped.rows).toEqual([
      { ID: "a-1", ID_2: "b-1" },
      { ID: "a-2", ID_2: "b-2" },
    ]);
  });

  it("keeps a column aliased __proto__ as an ordinary own property", () => {
    const shaped = shapeArrayRows([{ name: "__proto__", typeName: "INTEGER" }], [[1]]);
    const [row] = shaped.rows;

    expect(Object.keys(row ?? {})).toEqual(["__proto__"]);
    expect(JSON.stringify(row)).toBe('{"__proto__":1}');
  });

  it("keeps every column named like an Object.prototype member as an own property, a Buffer included", () => {
    const shaped = shapeArrayRows(
      [
        { name: "__proto__", typeName: "BLOB" },
        { name: "constructor", typeName: "NVARCHAR" },
        { name: "hasOwnProperty", typeName: "INTEGER" },
      ],
      [[Buffer.from([1]), "c", 2]],
    );
    const [row] = shaped.rows;

    // Assigned rather than defined, the Buffer would have become the row's prototype.
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row ?? {})).toEqual(["__proto__", "constructor", "hasOwnProperty"]);
    expect(Object.getOwnPropertyDescriptor(row, "__proto__")?.value).toEqual(Buffer.from([1]));
    expect(Object.getOwnPropertyDescriptor(row, "constructor")?.value).toBe("c");
    expect(Object.getOwnPropertyDescriptor(row, "hasOwnProperty")?.value).toBe(2);
  });

  it("re-encodes CESU-8 text LOB bytes as UTF-8 so characters outside the BMP survive", () => {
    const cesu8 = Buffer.concat([
      Buffer.from("xin chào ", "utf8"),
      CESU8_GRINNING_FACE,
      Buffer.from(" end", "utf8"),
    ]);
    const shaped = shapeArrayRows(
      [
        { name: "NC", typeName: "NCLOB" },
        { name: "C", typeName: "CLOB" },
      ],
      [[cesu8, Buffer.from("plain ascii", "utf8")]],
    );

    const [row] = shaped.rows;
    expect(row?.["NC"]).toEqual(Buffer.from("xin chào \u{1F600} end", "utf8"));
    expect(row?.["C"]).toEqual(Buffer.from("plain ascii", "utf8"));
  });

  it("leaves binary LOB bytes untouched even when they look like CESU-8", () => {
    const shaped = shapeArrayRows([{ name: "B", typeName: "BLOB" }], [[CESU8_GRINNING_FACE]]);

    expect(shaped.rows[0]?.["B"]).toEqual(CESU8_GRINNING_FACE);
  });

  it("names cells the column metadata does not cover instead of dropping them", () => {
    const shaped = shapeArrayRows([{ name: "A", typeName: "INTEGER" }], [[1, "x", "y"]]);

    expect(shaped.columns.map((column) => column.name)).toEqual(["A", "COLUMN_2", "COLUMN_3"]);
    expect(shaped.rows).toEqual([{ A: 1, COLUMN_2: "x", COLUMN_3: "y" }]);
    expect(shapeArrayRows([], [[7]]).rows).toEqual([{ COLUMN_1: 7 }]);
  });

  it("keeps NULL text LOB cells as null", () => {
    const shaped = shapeArrayRows([{ name: "NC", typeName: "NCLOB" }], [[null]]);

    expect(shaped.rows).toEqual([{ NC: null }]);
  });
});
