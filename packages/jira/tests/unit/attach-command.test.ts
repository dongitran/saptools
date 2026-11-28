import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { addAttachCommand } from "../../src/attach-command.js";

import {
  createCliHarness,
  jsonBody,
  jsonResponse,
  OAUTH_ARGS,
  requestSummary,
  TEST_AUTHORIZATION,
  TEST_REST_ROOT,
  uploadedFileNames,
  type CliHarness,
} from "./fixtures/cli-harness.js";

const uploadUrl = `${TEST_REST_ROOT}/issue/OPS-7/attachments`;
const contentUrl = `${TEST_REST_ROOT}/attachment/content/30001`;
const commentUrl = `${TEST_REST_ROOT}/issue/OPS-7/comment`;
const editMetaUrl = `${TEST_REST_ROOT}/issue/OPS-7/editmeta`;
const descriptionUrl = `${TEST_REST_ROOT}/issue/OPS-7?fields=description`;
const issueUrl = `${TEST_REST_ROOT}/issue/OPS-7`;
const mediaId = "11111111-2222-3333-4444-555555555555";
const shotAttachment = { filename: "shot.png", id: "30001", mimeType: "image/png", size: 8 };
const notesAttachment = { filename: "notes.txt", id: "30002", mimeType: "text/plain", size: 5 };
const inlineMediaDocument = {
  type: "doc",
  version: 1,
  content: [{
    type: "mediaSingle",
    attrs: { layout: "center" },
    content: [{ type: "media", attrs: { alt: "shot.png", collection: "", id: mediaId, type: "file" } }],
  }],
};

let harness: CliHarness;
let shotPath = "";
let notesPath = "";

beforeEach(async () => {
  harness = await createCliHarness();
  shotPath = join(harness.home, "shot.png");
  notesPath = join(harness.home, "notes.txt");
  await writeFile(shotPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await writeFile(notesPath, "hello", "utf8");
  harness.on("POST", uploadUrl, () => jsonResponse([shotAttachment]));
  harness.on("GET", contentUrl, () => new Response(null, {
    headers: { location: `https://api.media.atlassian.com/file/${mediaId}/binary?token=signed` },
    status: 303,
  }));
});

afterEach(async () => {
  await harness.cleanup();
});

describe("jira attach", () => {
  it("uploads several files in one request and prints the attachments as JSON", async () => {
    harness.on("POST", uploadUrl, () => jsonResponse([shotAttachment, notesAttachment]));

    const { stdout } = await harness.run(addAttachCommand, [...OAUTH_ARGS, "attach", "OPS-7", shotPath, notesPath, "--json"]);

    expect(JSON.parse(stdout)).toEqual({ attachments: [shotAttachment, notesAttachment], issueKey: "OPS-7" });
    expect(requestSummary(harness.requests())).toEqual([`POST ${uploadUrl}`]);
    expect(uploadedFileNames(harness.requests()[0])).toEqual(["shot.png", "notes.txt"]);
  });

  it("lists every uploaded file in human output when no embed is requested", async () => {
    harness.on("POST", uploadUrl, () => jsonResponse([shotAttachment, notesAttachment]));

    const { stdout } = await harness.run(addAttachCommand, [...OAUTH_ARGS, "attach", "OPS-7", shotPath, notesPath]);

    expect(stdout).toBe("Uploaded to OPS-7: shot.png, notes.txt\n");
  });

  it("embeds the uploaded image inline in a new comment", async () => {
    harness.on("POST", commentUrl, () => jsonResponse({ id: "10050" }, 201));

    const { stdout } = await harness.run(addAttachCommand, [...OAUTH_ARGS, "attach", "OPS-7", shotPath, "--embed", "comment"]);

    expect(stdout).toBe("Uploaded to OPS-7: shot.png\nEmbedded inline in a new comment (id 10050).\n");
    expect(requestSummary(harness.requests())).toEqual([`POST ${uploadUrl}`, `GET ${contentUrl}`, `POST ${commentUrl}`]);
    expect(harness.requests()[1]?.headers.get("authorization")).toBe(TEST_AUTHORIZATION);
    expect(jsonBody(harness.requests()[2])).toEqual({ body: inlineMediaDocument });
  });

  it("appends the embedded image to an empty description and reports it in JSON", async () => {
    harness.on("GET", editMetaUrl, () => jsonResponse({
      fields: { description: { name: "Description", required: false, schema: { type: "string" } } },
    }));
    harness.on("GET", descriptionUrl, () => jsonResponse({ fields: { description: null } }));
    harness.on("PUT", issueUrl, () => new Response(null, { status: 204 }));

    const { stdout } = await harness.run(addAttachCommand, [
      ...OAUTH_ARGS, "attach", "OPS-7", shotPath, "--embed", "description", "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({
      attachments: [shotAttachment],
      embed: { resolved: true, target: "description" },
      issueKey: "OPS-7",
    });
    expect(requestSummary(harness.requests())).toEqual([
      `POST ${uploadUrl}`,
      `GET ${contentUrl}`,
      `GET ${editMetaUrl}`,
      `GET ${descriptionUrl}`,
      `PUT ${issueUrl}`,
    ]);
    expect(jsonBody(harness.requests()[4])).toEqual({ fields: { description: inlineMediaDocument } });
  });

  it("reports an unresolved embed without writing anything when Jira does not redirect", async () => {
    harness.on("GET", contentUrl, () => new Response(null, { status: 204 }));

    const { stdout } = await harness.run(addAttachCommand, [...OAUTH_ARGS, "attach", "OPS-7", shotPath, "--embed", "comment"]);

    expect(stdout).toBe(
      "Uploaded to OPS-7: shot.png\nInline embed into the comment was not attempted: Attachment content did not redirect (HTTP 204).\n",
    );
    expect(requestSummary(harness.requests())).toEqual([`POST ${uploadUrl}`, `GET ${contentUrl}`]);
  });

  it("skips the embed when Jira reports no uploaded attachment", async () => {
    harness.on("POST", uploadUrl, () => jsonResponse([]));

    const { stdout } = await harness.run(addAttachCommand, [
      ...OAUTH_ARGS, "attach", "OPS-7", shotPath, "--embed", "comment", "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({
      attachments: [],
      embed: { resolved: false, target: "comment", warning: "No attachment was uploaded." },
      issueKey: "OPS-7",
    });
    expect(requestSummary(harness.requests())).toEqual([`POST ${uploadUrl}`]);
  });

  it("validates --embed before uploading anything", async () => {
    await expect(harness.run(addAttachCommand, [...OAUTH_ARGS, "attach", "OPS-7", shotPath, "--embed", "inline"]))
      .rejects.toThrow("--embed <comment|description> must be comment or description");
    await expect(harness.run(addAttachCommand, [
      ...OAUTH_ARGS, "attach", "OPS-7", shotPath, notesPath, "--embed", "comment",
    ])).rejects.toThrow("--embed requires exactly one file: embed images one at a time.");
    expect(harness.requests()).toEqual([]);
  });
});
