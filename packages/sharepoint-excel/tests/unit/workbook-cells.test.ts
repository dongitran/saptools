import { describe, expect, it } from "vitest";

import type { JsonRow } from "../../src/types.js";
import {
  addWorkbookSheet,
  appendWorkbookRows,
  createWorkbookBytes,
  readWorkbookBytes,
  updateWorkbookCell,
} from "../../src/workbook/excel.js";

async function sheetRows(bytes: Uint8Array, sheetName: string, range?: string): Promise<readonly JsonRow[]> {
  const read = await readWorkbookBytes(bytes, range === undefined ? { sheetName } : { sheetName, range });
  return read.sheets[0]?.rows ?? [];
}

describe("workbook row writing", () => {
  it("writes array rows as given and fills record fields missing from the headers with null", async (): Promise<void> => {
    const bytes = await createWorkbookBytes({
      sheetName: "Orders",
      headers: ["Name", "Amount", "Note"],
      rows: [["Tea", 2, "hot"], { Name: "Coffee" }],
    });

    await expect(sheetRows(bytes, "Orders")).resolves.toEqual([
      ["Name", "Amount", "Note"],
      ["Tea", 2, "hot"],
      ["Coffee", null, null],
    ]);
  });

  it("appends records in the first record's key order when not matching the header row", async (): Promise<void> => {
    const initial = await createWorkbookBytes({ sheetName: "Orders", headers: ["Name", "Amount"], rows: [] });

    const updated = await appendWorkbookRows(
      initial,
      "Orders",
      [{ Amount: 8, Name: "Tea" }, { Name: "Cake", Amount: 5 }],
      false,
    );

    await expect(sheetRows(updated.bytes, "Orders")).resolves.toEqual([
      ["Name", "Amount"],
      [8, "Tea"],
      [5, "Cake"],
    ]);
  });

  it("appends records by their own keys to a new sheet that has no header row", async (): Promise<void> => {
    const initial = await createWorkbookBytes({ sheetName: "Orders", headers: ["Name"], rows: [] });
    const withInbox = await addWorkbookSheet(initial, "Inbox", []);

    const appended = await appendWorkbookRows(
      withInbox.bytes,
      "Inbox",
      [{ From: "ops", Note: null }, { From: "dev", Note: "deploy" }],
      true,
    );

    expect(withInbox.rowCount).toBe(0);
    expect(appended.rowCount).toBe(2);
    await expect(sheetRows(appended.bytes, "Inbox")).resolves.toEqual([
      ["ops", null],
      ["dev", "deploy"],
    ]);
  });

  it("leaves an unlabeled header column empty when matching records to headers", async (): Promise<void> => {
    const initial = await createWorkbookBytes({
      sheetName: "Stock",
      headers: [],
      rows: [["Item", null, "Qty"], ["Tea", "green", 3]],
    });

    const appended = await appendWorkbookRows(initial, "Stock", [{ Item: "Cake", Qty: 1 }], true);

    await expect(sheetRows(appended.bytes, "Stock")).resolves.toEqual([
      ["Item", null, "Qty"],
      ["Tea", "green", 3],
      ["Cake", null, 1],
    ]);
  });
});

describe("workbook cell reading", () => {
  it("serialises dates, formula results and other cell objects", async (): Promise<void> => {
    let bytes = await createWorkbookBytes({
      sheetName: "Log",
      headers: ["At", "Total", "Link", "Pending"],
      rows: [],
    });
    bytes = (await updateWorkbookCell(bytes, "Log", "A2", new Date("2024-01-02T03:04:05.000Z"))).bytes;
    bytes = (await updateWorkbookCell(bytes, "Log", "B2", { formula: "21*2", result: 42 })).bytes;
    bytes = (await updateWorkbookCell(bytes, "Log", "C2", { text: "Docs", hyperlink: "https://example.com/docs" })).bytes;
    bytes = (await updateWorkbookCell(bytes, "Log", "D2", { formula: "NOW()" })).bytes;

    await expect(sheetRows(bytes, "Log", "A2:D2")).resolves.toEqual([
      [
        "2024-01-02T03:04:05.000Z",
        42,
        JSON.stringify({ text: "Docs", hyperlink: "https://example.com/docs" }),
        JSON.stringify({ formula: "NOW()" }),
      ],
    ]);
  });
});
