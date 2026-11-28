import { describe, expect, it, vi } from "vitest";

import { createGraphClient } from "../../src/graph/client.js";
import type { FetchLike } from "../../src/graph/client.js";
import type { SharePointExcelSession } from "../../src/session.js";
import { createWorkbookBytes } from "../../src/workbook/excel.js";
import { createRemoteWorkbook, updateRemoteWorkbookCell } from "../../src/workbook/service.js";

function requestUrl(input: Parameters<FetchLike>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.toString() : input.url;
}

function sessionWith(fetchFn: FetchLike): SharePointExcelSession {
  return {
    token: { accessToken: "token", tokenType: "Bearer", expiresOn: 1 },
    client: createGraphClient({ accessToken: "token", baseUrl: "http://graph", fetchFn }),
    site: { id: "site", name: "demo", displayName: "Demo", webUrl: "" },
    drives: [{ id: "drive", name: "Documents", driveType: "documentLibrary", webUrl: "" }],
  };
}

describe("remote workbook service guards", () => {
  it("requires a non-empty workbook path before contacting Graph", async (): Promise<void> => {
    const fetchFn = vi.fn<FetchLike>();

    await expect(
      createRemoteWorkbook({ session: sessionWith(fetchFn) }, " / ", { sheetName: "Orders", headers: [], rows: [] }),
    ).rejects.toThrow("Workbook path is required");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses to replace a workbook whose drive item has no ETag", async (): Promise<void> => {
    const workbook = await createWorkbookBytes({ sheetName: "Orders", headers: ["Name"], rows: [] });
    const requests: string[] = [];
    const fetchFn: FetchLike = async (input, init) => {
      const url = requestUrl(input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith(":/content")) {
        return new Response(workbook.slice(), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "item-1", name: "book.xlsx", size: workbook.byteLength, file: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    await expect(
      updateRemoteWorkbookCell({ session: sessionWith(fetchFn) }, "Reports/book.xlsx", "Orders", "A2", "Tea"),
    ).rejects.toThrow("Cannot update Reports/book.xlsx: SharePoint item is missing an ETag");
    expect(requests).toEqual([
      "GET http://graph/drives/drive/root:/Reports/book.xlsx",
      "GET http://graph/drives/drive/root:/Reports/book.xlsx:/content",
    ]);
  });
});
