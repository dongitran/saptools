import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { addIssueCommand } from "../../src/issue-command.js";

import {
  createCliHarness,
  jsonResponse,
  OAUTH_ARGS,
  requestSummary,
  TEST_REST_ROOT,
  type CliHarness,
} from "./fixtures/cli-harness.js";

const detailFields = [
  "summary",
  "status",
  "priority",
  "assignee",
  "updated",
  "issuetype",
  "description",
  "comment",
  "attachment",
  "issuelinks",
].join(",");
const detailUrl = `${TEST_REST_ROOT}/issue/OPS-9?fields=${encodeURIComponent(detailFields)}&expand=renderedFields`;
const commentsUrl = `${TEST_REST_ROOT}/issue/OPS-9/comment?startAt=0&maxResults=100`;
const imageContentUrl = `${TEST_REST_ROOT}/attachment/content/20001`;
const notesContentUrl = `${TEST_REST_ROOT}/attachment/content/20002`;
const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const description = {
  type: "doc",
  version: 1,
  content: [
    { type: "paragraph", content: [{ type: "text", text: "See the diagram." }] },
    { type: "mediaSingle", content: [{ type: "media", attrs: { alt: "diagram.png", id: "20001", type: "file" } }] },
  ],
};
const diagramAttachment = { filename: "diagram.png", id: "20001", mimeType: "image/png", size: 8 };
const notesAttachment = { filename: "notes.txt", id: "20002", mimeType: "text/plain", size: 5 };
const detailHeader = [
  "OPS-9 Review the rollout",
  "Type: Task",
  "Status: In Progress",
  "Priority: High",
  "Assignee: Current User",
  "Updated: 2026-07-02T08:00:00.000+0000",
  "See the diagram.\n\n[image: diagram.png]",
  "Comments: 1",
  "Attachments: 2",
].join("\n");

let harness: CliHarness;

beforeEach(async () => {
  harness = await createCliHarness();
  harness.on("GET", detailUrl, () => jsonResponse({
    key: "OPS-9",
    fields: {
      summary: "Review the rollout",
      status: { name: "In Progress", statusCategory: { name: "In Progress" } },
      priority: { name: "High" },
      assignee: { displayName: "Current User" },
      issuetype: { name: "Task" },
      updated: "2026-07-02T08:00:00.000+0000",
      description,
      comment: { comments: [] },
      attachment: [diagramAttachment, notesAttachment],
      issuelinks: [],
    },
  }));
  harness.on("GET", commentsUrl, () => jsonResponse({
    comments: [{
      id: "10001",
      author: { displayName: "Reviewer" },
      body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Ship it" }] }] },
      created: "2026-07-02T09:00:00.000+0000",
    }],
    isLast: true,
  }));
  harness.on("GET", imageContentUrl, () => new Response(pngBytes, { headers: { "content-type": "image/png" } }));
  harness.on("GET", notesContentUrl, () => new Response("hello", { headers: { "content-type": "text/plain" } }));
});

afterEach(async () => {
  await harness.cleanup();
});

describe("jira issue", () => {
  it("prints issue detail JSON without downloading files when downloads are disabled", async () => {
    const { stdout } = await harness.run(addIssueCommand, [
      ...OAUTH_ARGS, "issue", "OPS-9", "--json", "--no-images", "--no-attachments",
    ]);

    expect(JSON.parse(stdout)).toEqual({
      assigneeDisplayName: "Current User",
      attachments: [diagramAttachment, notesAttachment],
      comments: [{
        authorDisplayName: "Reviewer",
        bodyText: "Ship it",
        created: "2026-07-02T09:00:00.000+0000",
        id: "10001",
      }],
      descriptionAdf: description,
      descriptionText: "See the diagram.\n\n[image: diagram.png]",
      images: [],
      issueType: "Task",
      key: "OPS-9",
      linkedCloneIssues: [],
      priority: "High",
      status: "In Progress",
      statusCategory: "In Progress",
      summary: "Review the rollout",
      updated: "2026-07-02T08:00:00.000+0000",
    });
    expect(requestSummary(harness.requests())).toEqual([`GET ${detailUrl}`, `GET ${commentsUrl}`]);
  });

  it("saves inline images and attachments into the requested folders and lists them", async () => {
    const imageDir = join(harness.home, "images");
    const attachmentDir = join(harness.home, "attachments");
    const imagePath = join(imageDir, "20001-diagram.png");
    const notesPath = join(attachmentDir, "20002-notes.txt");

    const { stdout } = await harness.run(addIssueCommand, [
      ...OAUTH_ARGS, "issue", "OPS-9",
      "--image-dir", imageDir,
      "--attachment-dir", attachmentDir,
      "--max-image-bytes", "1024",
      "--max-images", "5",
      "--max-attachment-bytes", "1024",
      "--max-attachments", "5",
    ]);

    expect(stdout).toBe([
      detailHeader,
      "Attachment files:",
      `diagram.png: ${pathToFileURL(imagePath).toString()}`,
      `notes.txt: ${pathToFileURL(notesPath).toString()}`,
      "Images:",
      `diagram.png: ${pathToFileURL(imagePath).toString()}`,
      "Clone links: 0",
      "",
    ].join("\n"));
    await expect(readFile(imagePath)).resolves.toEqual(Buffer.from(pngBytes));
    await expect(readFile(notesPath, "utf8")).resolves.toBe("hello");
    expect(requestSummary(harness.requests())).toEqual([
      `GET ${detailUrl}`,
      `GET ${commentsUrl}`,
      `GET ${imageContentUrl}`,
      `GET ${notesContentUrl}`,
    ]);
  });

  it("applies the per-file and count limits from the attachment flags", async () => {
    const { stdout } = await harness.run(addIssueCommand, [
      ...OAUTH_ARGS, "issue", "OPS-9",
      "--no-images",
      "--attachment-dir", join(harness.home, "attachments"),
      "--max-attachment-bytes", "4",
      "--max-attachments", "1",
    ]);

    expect(stdout).toContain([
      "Attachment files:",
      "diagram.png: Attachment exceeds the 4 byte download limit.",
      "notes.txt: Attachment was not downloaded because the 1 attachment limit was reached.",
    ].join("\n"));
    expect(requestSummary(harness.requests())).toEqual([`GET ${detailUrl}`, `GET ${commentsUrl}`]);
  });

  it("rejects non-positive or fractional limits before calling Jira", async () => {
    await expect(harness.run(addIssueCommand, [...OAUTH_ARGS, "issue", "OPS-9", "--max-images", "0"]))
      .rejects.toThrow("--max-images <number> must be a positive integer");
    await expect(harness.run(addIssueCommand, [...OAUTH_ARGS, "issue", "OPS-9", "--max-attachment-bytes", "1.5"]))
      .rejects.toThrow("--max-attachment-bytes <number> must be a positive integer");
    expect(harness.requests()).toEqual([]);
  });
});
