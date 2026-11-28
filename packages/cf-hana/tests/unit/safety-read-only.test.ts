// cspell:words NOWAIT NEXTVAL CURRVAL ORDINALITY
import { describe, expect, it } from "vitest";

import { ReadOnlyViolationError } from "../../src/errors.js";
import { assertGuardAllows, evaluateGuard } from "../../src/safety.js";

describe("evaluateGuard: reads with side effects in read-only mode", () => {
  it.each(["SELECT * INTO T2 FROM T1", "WITH X AS (SELECT 1 AS A FROM DUMMY) SELECT A INTO T2 FROM X"])(
    "refuses %j, which writes its result",
    (sql) => {
      expect(evaluateGuard(sql, { readOnly: true, allowDestructive: false })).toMatchObject({
        allowed: false,
        violation: "read-only",
        reason: "read-only mode blocks SELECT ... INTO, which writes its result",
      });
    },
  );

  const READ_ONLY = { readOnly: true, allowDestructive: false };

  it.each([
    "SELECT * FROM ORDERS FOR UPDATE",
    "SELECT * FROM ORDERS WHERE ID = 1 FOR UPDATE NOWAIT",
    "select * from orders\nfor update of status ignore locked",
    "SELECT * FROM ORDERS FOR SHARE LOCK",
    "WITH O AS (SELECT * FROM ORDERS) SELECT * FROM O FOR UPDATE",
  ])("refuses the row-locking read %j", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY)).toMatchObject({
      allowed: false,
      violation: "read-only",
      reason: "read-only mode blocks SELECT ... FOR UPDATE/FOR SHARE LOCK, which locks the rows it reads",
    });
  });

  it.each(["SELECT ORDER_SEQ.NEXTVAL FROM DUMMY", 'SELECT "APP"."ORDER_SEQ" . nextval AS N FROM DUMMY'])(
    "refuses %j, which advances a sequence",
    (sql) => {
      expect(evaluateGuard(sql, READ_ONLY)).toMatchObject({
        allowed: false,
        violation: "read-only",
        reason: "read-only mode blocks NEXTVAL, which advances the sequence",
      });
    },
  );

  it.each([
    "SELECT 'FOR UPDATE' AS NOTE, 'S.NEXTVAL' AS T FROM DUMMY",
    "SELECT * FROM ORDERS -- FOR UPDATE\n",
    "SELECT ORDER_SEQ.CURRVAL FROM DUMMY",
    "SELECT * FROM ORDERS FOR JSON",
  ])("still allows the plain read %j", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY).allowed).toBe(true);
  });

  it("leaves locking reads to the other guards when read-only mode is off", () => {
    expect(evaluateGuard("SELECT * FROM ORDERS FOR UPDATE", { readOnly: false, allowDestructive: false }).allowed).toBe(
      true,
    );
    expect(
      evaluateGuard("SELECT * FROM (SELECT * FROM T FOR UPDATE) X", { readOnly: false, allowDestructive: false })
        .allowed,
    ).toBe(true);
  });

  it.each([
    "SELECT * FROM (SELECT * FROM T FOR UPDATE) X",
    "WITH X AS (SELECT * FROM T FOR UPDATE) SELECT * FROM X",
    "SELECT 1 FROM DUMMY UNION ALL (SELECT ID FROM T2 FOR UPDATE)",
    "SELECT * FROM T WHERE ID IN (SELECT ID FROM U FOR UPDATE NOWAIT)",
    "SELECT * FROM (SELECT * FROM T FOR SHARE LOCK) X",
    "WITH X AS (SELECT * FROM T for share lock) SELECT * FROM X",
  ])("refuses the row-locking read nested in %j", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY)).toMatchObject({
      allowed: false,
      violation: "read-only",
      reason: "read-only mode blocks SELECT ... FOR UPDATE/FOR SHARE LOCK, which locks the rows it reads",
    });
  });

  it.each([
    "SELECT * FROM (SELECT A INTO T2 FROM T) X",
    "WITH X AS (SELECT A INTO T2 FROM T) SELECT * FROM X",
    "SELECT 1 FROM DUMMY UNION ALL (SELECT ID INTO T2 FROM T)",
  ])("refuses the SELECT ... INTO nested in %j", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY)).toMatchObject({
      allowed: false,
      violation: "read-only",
      reason: "read-only mode blocks SELECT ... INTO, which writes its result",
    });
  });

  it.each([
    "SELECT {call P()} AS A FROM DUMMY",
    "SELECT {?= call F()} AS A FROM DUMMY",
    "SELECT { ? = CALL APP.F(1) } AS A FROM DUMMY",
    "SELECT { /* note */ call P() } AS A FROM DUMMY",
    "SELECT * FROM (SELECT {call P()} AS A FROM DUMMY) X",
    "WITH X AS (SELECT {Call P()} AS A FROM DUMMY) SELECT * FROM X",
  ])("refuses the procedure-call escape in %j", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY)).toMatchObject({
      allowed: false,
      violation: "read-only",
      reason: "read-only mode blocks an ODBC {call ...} escape, which runs a procedure",
    });
  });

  it.each([
    "SELECT {fn CONCAT('a', 'b')} AS A FROM DUMMY",
    "SELECT {d '2024-01-02'} AS D, {ts '2024-01-02 03:04:05'} AS TS FROM DUMMY",
    "SELECT {fn LENGTH({fn CONCAT('call', 'x')})} AS A FROM DUMMY",
    "SELECT '{call P()}' AS NOTE FROM DUMMY",
    'SELECT "{call P()}" FROM T',
    "SELECT 1 AS A FROM DUMMY -- {call P()}\n",
    "SELECT CALL FROM T",
  ])("still allows %j, which calls no procedure", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY).allowed).toBe(true);
  });

  it.each([
    "SELECT * FROM (SELECT 'FOR UPDATE' AS NOTE, 'X INTO Y' AS B FROM DUMMY) X",
    "SELECT * FROM (SELECT 1 AS A FROM DUMMY /* FOR UPDATE */) X",
    'SELECT * FROM (SELECT "INTO", "FOR" FROM T) X',
    "SELECT * FROM (SELECT ID FROM T FOR JSON) X",
    "SELECT * FROM (SELECT ID FROM T FOR XML) X",
    "SELECT * FROM JSON_TABLE(T.DOC, '$.items[*]' COLUMNS (RN FOR ORDINALITY, NAME NVARCHAR(20) PATH '$.name')) J",
    "SELECT * FROM (SELECT * FROM T FOR SYSTEM_TIME AS OF '2024-01-01') X",
    "SELECT INTO_DATE, UPDATED_AT, A$INTO FROM (SELECT INTO_DATE, UPDATED_AT, A$INTO FROM T) X",
    "SELECT SUBSTRING(NOTE FROM 1 FOR 3) FROM (SELECT NOTE FROM T) X",
  ])("still allows the nested plain read %j", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY).allowed).toBe(true);
  });

  it.each([
    "SELECT X.NEXTVAL$ FROM (SELECT 3 AS NEXTVAL$ FROM DUMMY) X",
    "SELECT X.NEXTVAL# FROM (SELECT 3 AS NEXTVAL# FROM DUMMY) X",
  ])("does not mistake the identifier in %j for NEXTVAL", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY).allowed).toBe(true);
  });

  it("still refuses NEXTVAL nested in a subquery", () => {
    expect(evaluateGuard("SELECT * FROM (SELECT ORDER_SEQ.NEXTVAL AS N FROM DUMMY) X", READ_ONLY)).toMatchObject({
      allowed: false,
      reason: "read-only mode blocks NEXTVAL, which advances the sequence",
    });
  });
});

describe("evaluateGuard: a WITH statement read-only mode cannot resolve", () => {
  const READ_ONLY = { readOnly: true, allowDestructive: false };

  it.each([
    "WITH garbage",
    "WITH not even close to a real CTE list",
    "WITH X AS (SELECT 1 A FROM DUMMY), SELECT * FROM X",
  ])("refuses %j with its own reason", (sql) => {
    expect(evaluateGuard(sql, READ_ONLY)).toMatchObject({
      allowed: false,
      violation: "read-only",
      reason: "read-only mode cannot tell whether this WITH statement is a read because its CTE list does not parse",
    });
    expect(() => {
      assertGuardAllows(sql, READ_ONLY);
    }).toThrow(ReadOnlyViolationError);
  });

  it("keeps the general reason for a WITH statement that resolves to something other than a read", () => {
    expect(evaluateGuard("WITH X AS (SELECT 1 FROM DUMMY) CALL P()", READ_ONLY).reason).toBe(
      "read-only mode only permits SELECT/WITH statements",
    );
    expect(evaluateGuard("WITH X AS (SELECT 1 FROM DUMMY) DELETE FROM T WHERE ID = 1", READ_ONLY).reason).toBe(
      "read-only mode blocks DML statements",
    );
  });
});
