import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { textToAdfDocument } from "../../src/adf.js";
import { addCommentCommands } from "../../src/comment-commands.js";

import {
  createCliHarness,
  jsonBody,
  jsonResponse,
  OAUTH_ARGS,
  requestSummary,
  TEST_CLOUD_ID,
  TEST_REST_ROOT,
  type CliHarness,
} from "./fixtures/cli-harness.js";

const commentsUrl = `${TEST_REST_ROOT}/issue/OPS-5/comment`;
const commentUrl = `${TEST_REST_ROOT}/issue/OPS-5/comment/10001`;
const commentBody = textToAdfDocument("Recover me");
const storedComment = {
  authorDisplayName: "Synthetic Reviewer",
  body: commentBody,
  created: "2026-07-01T10:00:00.000+0000",
  id: "10001",
  updated: "2026-07-01T11:00:00.000+0000",
};

let harness: CliHarness;
let backupPath = "";
let backupExistedAtDelete: boolean | null = null;

beforeEach(async () => {
  harness = await createCliHarness();
  backupPath = join(harness.home, ".saptools", "jira", "clouds", TEST_CLOUD_ID, "comments", "OPS-5", "10001.json");
  backupExistedAtDelete = null;
  harness.on("POST", commentsUrl, () => jsonResponse({ id: "10077" }, 201));
  harness.on("GET", commentUrl, () => jsonResponse({
    author: { accountId: "synthetic-reviewer", displayName: "Synthetic Reviewer" },
    body: commentBody,
    created: "2026-07-01T10:00:00.000+0000",
    id: "10001",
    updated: "2026-07-01T11:00:00.000+0000",
  }));
  harness.on("DELETE", commentUrl, () => {
    backupExistedAtDelete = existsSync(backupPath);
    return new Response(null, { status: 204 });
  });
});

afterEach(async () => {
  await harness.cleanup();
});

describe("jira comment", () => {
  it("adds a plain-text comment and prints the new comment ID as JSON", async () => {
    const { stdout } = await harness.run(addCommentCommands, [
      ...OAUTH_ARGS, "comment", "OPS-5", "--text", "Looks good", "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({ commentId: "10077", issueKey: "OPS-5" });
    expect(requestSummary(harness.requests())).toEqual([`POST ${commentsUrl}`]);
    expect(jsonBody(harness.requests()[0])).toEqual({ body: textToAdfDocument("Looks good") });
  });

  it("adds a raw ADF comment from a file and confirms it in human output", async () => {
    const adf = { type: "doc", version: 1, content: [{ type: "rule" }] };
    const adfPath = join(harness.home, "comment.json");
    await writeFile(adfPath, JSON.stringify(adf), "utf8");

    const { stdout } = await harness.run(addCommentCommands, [...OAUTH_ARGS, "comment", "OPS-5", "--adf-file", adfPath]);

    expect(stdout).toBe("Comment added to OPS-5.\n");
    expect(jsonBody(harness.requests()[0])).toEqual({ body: adf });
  });
});

describe("jira comment-delete", () => {
  it("writes the local backup under HOME before deleting the comment", async () => {
    const { stdout } = await harness.run(addCommentCommands, [...OAUTH_ARGS, "comment-delete", "OPS-5", "10001"]);

    expect(stdout).toBe(`Deleted comment 10001 on OPS-5. Backup saved to ${backupPath}\n`);
    expect(requestSummary(harness.requests())).toEqual([`GET ${commentUrl}`, `DELETE ${commentUrl}`]);
    expect(backupExistedAtDelete).toBe(true);
    expect(JSON.parse(await readFile(backupPath, "utf8"))).toEqual(storedComment);
  });

  it("prints the deletion result as JSON", async () => {
    const { stdout } = await harness.run(addCommentCommands, [
      ...OAUTH_ARGS, "comment-delete", "OPS-5", "10001", "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({ backupPath, commentId: "10001", deleted: true, issueKey: "OPS-5" });
  });

  it("deletes nothing and writes no backup when the comment cannot be loaded", async () => {
    harness.on("GET", commentUrl, () => new Response("missing", { status: 404 }));

    await expect(harness.run(addCommentCommands, [...OAUTH_ARGS, "comment-delete", "OPS-5", "10001"]))
      .rejects.toThrow("Jira issue comment could not be loaded. (HTTP 404)");
    expect(requestSummary(harness.requests())).toEqual([`GET ${commentUrl}`]);
    expect(existsSync(backupPath)).toBe(false);
  });
});
