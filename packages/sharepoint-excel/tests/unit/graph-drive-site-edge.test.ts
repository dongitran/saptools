import { describe, expect, it } from "vitest";

import { createGraphClient, GraphHttpError } from "../../src/graph/client.js";
import type { FetchLike, GraphClient } from "../../src/graph/client.js";
import { getDriveItemByPath, listDrives, selectDrive, uploadNewDriveFile } from "../../src/graph/drive.js";
import { parseSiteRef, resolveSite } from "../../src/graph/site.js";

interface QueuedGraph {
  readonly client: GraphClient;
  readonly urls: string[];
}

function requestUrl(input: Parameters<FetchLike>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.toString() : input.url;
}

function queuedGraph(...responses: Response[]): QueuedGraph {
  const urls: string[] = [];
  const fetchFn: FetchLike = async (input) => {
    urls.push(requestUrl(input));
    const next = responses.shift();
    if (next === undefined) {
      throw new Error("Unexpected extra Graph request");
    }
    return next;
  };
  return { client: createGraphClient({ accessToken: "token", baseUrl: "http://graph", fetchFn }), urls };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const accessDenied = { error: { code: "accessDenied", message: "Access denied" } };

describe("Graph drive edge cases", () => {
  it("maps folder items together with their cTag and webUrl", async (): Promise<void> => {
    const { client, urls } = queuedGraph(
      jsonResponse(200, {
        id: "folder-1",
        name: "Reports",
        size: 2048,
        eTag: '"etag-1"',
        cTag: '"ctag-1"',
        webUrl: "https://contoso.sharepoint.example/Reports",
        folder: { childCount: 3 },
      }),
    );

    await expect(getDriveItemByPath(client, "drive-1", "Reports/")).resolves.toEqual({
      id: "folder-1",
      name: "Reports",
      isFolder: true,
      size: 2048,
      eTag: '"etag-1"',
      cTag: '"ctag-1"',
      webUrl: "https://contoso.sharepoint.example/Reports",
    });
    expect(urls).toEqual(["http://graph/drives/drive-1/root:/Reports"]);
  });

  it("reads the drive root when the path is only slashes", async (): Promise<void> => {
    const { client, urls } = queuedGraph(jsonResponse(200, { id: "root", name: "root", folder: {} }));

    const root = await getDriveItemByPath(client, "drive 1", "/");

    expect(root?.isFolder).toBe(true);
    expect(urls).toEqual(["http://graph/drives/drive%201/root"]);
  });

  it("rethrows Graph errors other than 404 from item lookups", async (): Promise<void> => {
    const { client } = queuedGraph(jsonResponse(403, accessDenied));

    const lookup = getDriveItemByPath(client, "drive-1", "Reports/book.xlsx");

    await expect(lookup).rejects.toBeInstanceOf(GraphHttpError);
    await expect(lookup).rejects.toMatchObject({ status: 403, code: "accessDenied" });
  });

  it("returns no drives when the drive list response has no value array", async (): Promise<void> => {
    const { client } = queuedGraph(jsonResponse(200, { "@odata.context": "drives" }));

    await expect(listDrives(client, "site-1")).resolves.toEqual([]);
  });

  it("refuses to pick a drive from a site without document libraries", () => {
    expect(() => selectDrive([], undefined)).toThrow("SharePoint site has no drives (document libraries)");
    expect(() => selectDrive([], "Documents")).toThrow("SharePoint site has no drives (document libraries)");
  });

  it("stops before uploading when the upload session has no uploadUrl", async (): Promise<void> => {
    const { client, urls } = queuedGraph(
      jsonResponse(404, { error: { code: "itemNotFound", message: "missing" } }),
      jsonResponse(200, { expirationDateTime: "2026-01-01T00:00:00Z" }),
    );

    await expect(
      uploadNewDriveFile(client, "drive-1", "Reports/book.xlsx", new Uint8Array([1, 2, 3])),
    ).rejects.toThrow("Graph upload session response missing uploadUrl");
    expect(urls).toEqual([
      "http://graph/drives/drive-1/root:/Reports/book.xlsx",
      "http://graph/drives/drive-1/root:/Reports/book.xlsx:/createUploadSession",
    ]);
  });
});

describe("SharePoint site reference parsing", () => {
  it("strips query strings and fragments and decodes host/path references", () => {
    expect(parseSiteRef("contoso.sharepoint.example/sites/Team%20Site/?web=1#files")).toEqual({
      hostname: "contoso.sharepoint.example",
      sitePath: "sites/Team Site",
    });
  });

  it("rejects empty, path-less and badly encoded references", () => {
    expect(() => parseSiteRef("   ")).toThrow("Site reference is empty");
    expect(() => parseSiteRef("https://contoso.sharepoint.example/")).toThrow(
      'Invalid site reference "https://contoso.sharepoint.example/". Missing hostname or site path',
    );
    expect(() => parseSiteRef("contoso.sharepoint.example/sites/%E0%A4%A")).toThrow(
      'Invalid site reference "contoso.sharepoint.example/sites/%E0%A4%A". Site path has invalid encoding',
    );
  });
});

describe("SharePoint site resolution", () => {
  const ref = { hostname: "contoso.sharepoint.example", sitePath: "sites/finance" };

  it("rethrows Graph errors other than 404 unchanged", async (): Promise<void> => {
    const { client } = queuedGraph(jsonResponse(403, accessDenied));

    const resolving = resolveSite(client, ref);

    await expect(resolving).rejects.toBeInstanceOf(GraphHttpError);
    await expect(resolving).rejects.toMatchObject({ status: 403, detail: "Access denied" });
  });

  it("rejects a site response without an id", async (): Promise<void> => {
    const { client } = queuedGraph(jsonResponse(200, { name: "finance" }));

    await expect(resolveSite(client, ref)).rejects.toThrow(
      "Site response missing id for contoso.sharepoint.example/sites/finance",
    );
  });
});
