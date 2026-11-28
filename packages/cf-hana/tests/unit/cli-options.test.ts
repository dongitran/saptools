import { describe, expect, it } from "vitest";

import {
  formatUsageError,
  integerOption,
  parseQualifiedName,
  shellArgument,
} from "../../src/cli-options.js";

describe("integerOption", () => {
  const parseRow = integerOption("--row");

  it("parses integers, including surrounding spaces and a sign", () => {
    expect(parseRow("42")).toBe(42);
    expect(parseRow(" 7 ")).toBe(7);
    expect(parseRow("-3")).toBe(-3);
  });

  it("names the option when the value is not an integer", () => {
    expect(() => parseRow("abc")).toThrow('--row must be an integer; received "abc"');
    expect(() => parseRow("1.5")).toThrow('--row must be an integer; received "1.5"');
    expect(() => parseRow("")).toThrow('--row must be an integer; received ""');
  });

  it("names the option when the integer is too large to be exact", () => {
    expect(() => parseRow("99999999999999999999")).toThrow(
      '--row must be a safe integer; received "99999999999999999999"',
    );
  });
});

describe("shellArgument", () => {
  it("leaves a plain value as it is", () => {
    expect(shellArgument("CONTENT")).toBe("CONTENT");
    expect(shellArgument("hana-primary")).toBe("hana-primary");
  });

  it("single-quotes a value a shell would split or expand", () => {
    expect(shellArgument("MY COL")).toBe("'MY COL'");
    expect(shellArgument("it's")).toBe("'it'\\''s'");
    expect(shellArgument("$HOME")).toBe("'$HOME'");
    expect(shellArgument("")).toBe("''");
  });
});

describe("parseQualifiedName", () => {
  it("splits plain names at the first dot and keeps them as written", () => {
    expect(parseQualifiedName("APP.ORDERS")).toEqual({ schema: "APP", table: "ORDERS" });
    expect(parseQualifiedName("app.Orders")).toEqual({ schema: "app", table: "Orders" });
    expect(parseQualifiedName("APP.ORDERS.ID")).toEqual({ schema: "APP", table: "ORDERS.ID" });
  });

  it("reads SQL-quoted parts, so names may hold dots and quotes", () => {
    expect(parseQualifiedName('"APP"."ORDERS"')).toEqual({ schema: "APP", table: "ORDERS" });
    expect(parseQualifiedName('"MY.SCHEMA".ORDERS')).toEqual({ schema: "MY.SCHEMA", table: "ORDERS" });
    expect(parseQualifiedName('APP."ORDER.LINES"')).toEqual({ schema: "APP", table: "ORDER.LINES" });
    expect(parseQualifiedName('"A""B"."C"')).toEqual({ schema: 'A"B', table: "C" });
  });

  it.each(["ORDERS", ".ORDERS", "APP.", '"APP', '"APP".', '"APP"ORDERS', 'APP."ORDERS"X', 'APP."ORDERS'])(
    "refuses %j as not schema.table",
    (value) => {
      expect(() => parseQualifiedName(value)).toThrow(`Expected schema.table but received "${value}"`);
    },
  );

  it("names a blank part", () => {
    expect(() => parseQualifiedName(" .ORDERS")).toThrow('the schema name in " .ORDERS" is empty');
    expect(() => parseQualifiedName('"".ORDERS')).toThrow('the schema name in """.ORDERS" is empty');
    expect(() => parseQualifiedName("APP. ")).toThrow('the table name in "APP. " is empty');
  });
});

describe("formatUsageError", () => {
  it("replaces commander's error prefix with the CLI name", () => {
    expect(formatUsageError("error: unknown option '--bogus'\n")).toBe(
      "cf-hana: unknown option '--bogus'\n",
    );
    expect(formatUsageError("error: missing required argument 'selector'\n")).toBe(
      "cf-hana: missing required argument 'selector'\n",
    );
  });

  it("points an argument that starts with a dash, such as commented SQL, at the -- separator", () => {
    expect(formatUsageError("error: unknown option '-- note\nSELECT 1 FROM DUMMY'\n")).toBe(
      "cf-hana: unknown option '-- note\nSELECT 1 FROM DUMMY'\n" +
        'cf-hana: an argument that starts with "-", such as SQL that begins with a -- comment, ' +
        'must come after a "--" separator, with every option before it, for example: ' +
        'cf-hana query <selector> [options] -- "<sql>"\n',
    );
  });

  it("leaves other text unchanged", () => {
    expect(formatUsageError("Usage: cf-hana [options]\n")).toBe("Usage: cf-hana [options]\n");
  });
});
