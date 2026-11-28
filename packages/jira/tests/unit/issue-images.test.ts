import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  collectAdfMediaReferences,
  collectDescriptionImageReferences,
  hydrateIssueImages,
  type JiraIssueImageReference,
} from "../../src/issue-images.js";
import type { JiraIssueAttachment, JiraIssueDetail } from "../../src/types.js";

type FetchInput = Parameters<typeof fetch>[0];

const baseUrl = "https://jira-api.example.com/ex/jira/cloud-1";
const authorization = "Bearer secret-access-token";
const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const contentUrlPrefix = `${baseUrl}/rest/api/3/attachment/content/`;

let imageOutputDir = "";

beforeEach(async () => {
  imageOutputDir = await mkdtemp(join(tmpdir(), "saptools-jira-issue-images-"));
});

afterEach(async () => {
  await rm(imageOutputDir, { force: true, recursive: true });
});

describe("Jira inline image matching", () => {
  it("matches inline media to an image attachment by file name when no id matches", async () => {
    const fetchMock = imageFetch();
    const detail = issueDetail([
      attachment("20001", "diagram.png", "image/png"),
      attachment("20002", "notes.txt", "text/plain"),
    ]);

    const hydrated = await hydrateIssueImages(
      detail,
      [reference({ filename: " Diagram.PNG ", mediaId: "5f0c2a8e-media-id" })],
      { authorization, baseUrl, cloudId: "cloud-1", fetchImpl: fetchMock, imageOutputDir, issueKey: "OPS-1" },
    );

    expect(hydrated.images).toEqual([
      expect.objectContaining({ attachmentId: "20001", filename: "diagram.png", source: "description" }),
    ]);
    expect(requestedAttachmentIds(fetchMock)).toEqual(["20001"]);
  });

  it("pairs unresolved media with the remaining image attachments in order when the counts match", async () => {
    const fetchMock = imageFetch();
    const detail = issueDetail([
      attachment("20001", "first.png", "image/png"),
      attachment("20002", "notes.txt", "text/plain"),
      attachment("20003", "second.png", "image/png"),
    ]);

    const hydrated = await hydrateIssueImages(
      detail,
      [reference({ commentId: "c-1", source: "comment" }), reference({ commentId: "c-2", source: "comment" })],
      { authorization, baseUrl, cloudId: "cloud-1", fetchImpl: fetchMock, imageOutputDir, issueKey: "OPS-1" },
    );

    expect(hydrated.images).toEqual([
      expect.objectContaining({ attachmentId: "20001", commentId: "c-1", source: "comment" }),
      expect.objectContaining({ attachmentId: "20003", commentId: "c-2", source: "comment" }),
    ]);
    expect(requestedAttachmentIds(fetchMock)).toEqual(["20001", "20003"]);
  });

  it("returns the issue unchanged when media cannot be paired with image attachments unambiguously", async () => {
    const fetchMock = imageFetch();
    const detail = issueDetail([attachment("20001", "first.png", "image/png")]);

    const hydrated = await hydrateIssueImages(
      detail,
      [reference({ filename: "missing.png" }), reference()],
      { authorization, baseUrl, cloudId: "cloud-1", fetchImpl: fetchMock, imageOutputDir, issueKey: "OPS-1" },
    );

    expect(hydrated).toBe(detail);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads attachment ids from rendered description HTML when the ADF has no media nodes", () => {
    const plainDescription = {
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text: "No media here" }] }],
    };
    const renderedHtml = [
      '<p><img data-attachment-id="20003" src="/images/icons/x.png">',
      '<img src="https://cdn.example.test/logo.png">',
      '<img src="https://site.example.test/secure/attachment/20004/a.png"></p>',
    ].join("");

    expect(collectDescriptionImageReferences(plainDescription, renderedHtml)).toEqual([
      { attachmentIdHint: "20003", filename: "", mediaId: "", source: "description" },
      { attachmentIdHint: "20004", filename: "", mediaId: "", source: "description" },
    ]);
  });

  it("treats media nodes without usable attrs as references with empty ids and names", () => {
    const document = {
      type: "doc",
      content: [
        { type: "media" },
        { type: "mediaSingle", content: [{ type: "media", attrs: { alt: 42, id: null } }] },
      ],
    };

    expect(collectAdfMediaReferences(document, "comment", "c-9")).toEqual([
      { attachmentIdHint: null, commentId: "c-9", filename: "", mediaId: "", source: "comment" },
      { attachmentIdHint: null, commentId: "c-9", filename: "", mediaId: "", source: "comment" },
    ]);
  });
});

function imageFetch() {
  return vi.fn(async (_input: FetchInput, _init?: RequestInit) => {
    return await Promise.resolve(new Response(pngBytes, { headers: { "content-type": "image/png" } }));
  });
}

function requestedAttachmentIds(fetchMock: ReturnType<typeof imageFetch>): string[] {
  return fetchMock.mock.calls.map(([input]) => requestUrl(input).replace(contentUrlPrefix, ""));
}

function requestUrl(input: FetchInput): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function attachment(id: string, filename: string, mimeType: string): JiraIssueAttachment {
  return { filename, id, mimeType, size: pngBytes.byteLength };
}

function reference(overrides: Partial<JiraIssueImageReference> = {}): JiraIssueImageReference {
  return { attachmentIdHint: null, filename: "", mediaId: "", source: "description", ...overrides };
}

function issueDetail(attachments: readonly JiraIssueAttachment[]): JiraIssueDetail {
  return {
    assigneeDisplayName: null,
    attachments,
    comments: [],
    descriptionAdf: null,
    descriptionText: "",
    images: [],
    issueType: "Task",
    key: "OPS-1",
    linkedCloneIssues: [],
    priority: null,
    status: "Open",
    statusCategory: "To Do",
    summary: "Inline images",
    updated: "2026-05-01T08:20:00.000+0000",
  };
}
