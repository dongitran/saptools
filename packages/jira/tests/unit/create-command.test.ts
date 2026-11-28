import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { textToAdfDocument } from "../../src/adf.js";
import { addCreateCommand } from "../../src/create-command.js";

import {
  createCliHarness,
  jsonBody,
  jsonResponse,
  OAUTH_ARGS,
  requestSummary,
  TEST_REST_ROOT,
  uploadedFileNames,
  type CliHarness,
} from "./fixtures/cli-harness.js";

const issueTypesUrl = `${TEST_REST_ROOT}/issue/createmeta/OPS/issuetypes?startAt=0&maxResults=50`;
const taskFieldsUrl = `${TEST_REST_ROOT}/issue/createmeta/OPS/issuetypes/1?startAt=0&maxResults=50`;
const subtaskFieldsUrl = `${TEST_REST_ROOT}/issue/createmeta/OPS/issuetypes/3?startAt=0&maxResults=50`;
const createUrl = `${TEST_REST_ROOT}/issue`;
const myselfUrl = `${TEST_REST_ROOT}/myself`;
const assigneeUrl = `${TEST_REST_ROOT}/issue/OPS-101/assignee`;
const attachmentsUrl = `${TEST_REST_ROOT}/issue/OPS-101/attachments`;
const createArgs = [...OAUTH_ARGS, "create", "Fix the deploy", "--project", "OPS"] as const;
const alwaysRequiredFields = [
  { fieldId: "summary", name: "Summary", required: true, schema: { type: "string" } },
  { fieldId: "issuetype", name: "Issue Type", required: true, schema: { type: "issuetype" } },
  { fieldId: "project", name: "Project", required: true, schema: { type: "project" } },
  { fieldId: "reporter", name: "Reporter", required: true, schema: { type: "user" } },
];
const currentUser = { accountId: "account-me", active: true, displayName: "Current User" };

let harness: CliHarness;

beforeEach(async () => {
  harness = await createCliHarness();
  harness.on("GET", issueTypesUrl, () => jsonResponse({
    isLast: true,
    issueTypes: [
      { id: "1", name: "Task", subtask: false },
      { id: "3", name: "Subtask", subtask: true },
    ],
  }));
  harness.on("GET", taskFieldsUrl, () => jsonResponse({
    isLast: true,
    fields: [
      ...alwaysRequiredFields,
      {
        fieldId: "priority",
        name: "Priority",
        schema: { type: "priority" },
        allowedValues: [{ id: "1", name: "High" }, { id: "3", name: "Low" }],
      },
      { fieldId: "labels", name: "Labels", schema: { type: "array", items: "string" } },
      { fieldId: "description", name: "Description", schema: { type: "doc" } },
      {
        fieldId: "customfield_10201",
        name: "Environment",
        schema: { type: "string", custom: "com.atlassian.jira.plugin.system.customfieldtypes:textfield" },
      },
      {
        fieldId: "customfield_10202",
        name: "Release Notes",
        schema: { type: "string", custom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea" },
      },
    ],
  }));
  harness.on("GET", subtaskFieldsUrl, () => jsonResponse({
    isLast: true,
    fields: [...alwaysRequiredFields, { fieldId: "parent", name: "Parent", required: true, schema: { type: "issuelink" } }],
  }));
  harness.on("POST", createUrl, () => jsonResponse({ id: "10001", key: "OPS-101" }, 201));
  harness.on("GET", myselfUrl, () => jsonResponse(currentUser));
  harness.on("PUT", assigneeUrl, () => new Response(null, { status: 204 }));
});

afterEach(async () => {
  await harness.cleanup();
});

describe("jira create", () => {
  it("creates an issue from the required flags only and prints JSON without assignee or attachments", async () => {
    const { stderr, stdout } = await harness.run(addCreateCommand, [...createArgs, "--type", "task", "--json"]);

    expect(JSON.parse(stdout)).toEqual({ id: "10001", issueKey: "OPS-101", issueType: "Task" });
    expect(stderr).toBe("");
    expect(requestSummary(harness.requests())).toEqual([
      `GET ${issueTypesUrl}`,
      `GET ${taskFieldsUrl}`,
      `POST ${createUrl}`,
    ]);
    expect(jsonBody(harness.requests()[2])).toEqual({
      fields: { issuetype: { id: "1" }, project: { key: "OPS" }, summary: "Fix the deploy" },
    });
  });

  it("sends the description, priority, deduplicated labels, custom fields, and notify flag in one create", async () => {
    const notesPath = join(harness.home, "release-notes.txt");
    await writeFile(notesPath, "Ships the fix.", "utf8");
    harness.on("POST", `${createUrl}?notifyUsers=false`, () => jsonResponse({ id: "10002", key: "OPS-102" }, 201));

    const { stdout } = await harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Task",
      "--text", "Roll back first.",
      "--priority", "high",
      "--label", "ops", "--label", " ops ", "--label", "urgent",
      "--field", "Environment=prod",
      "--field-file", `Release Notes=${notesPath}`,
      "--no-notify-users",
      "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({ id: "10002", issueKey: "OPS-102", issueType: "Task" });
    expect(requestSummary(harness.requests()).at(-1)).toBe(`POST ${createUrl}?notifyUsers=false`);
    expect(jsonBody(harness.requests().at(-1))).toEqual({
      fields: {
        customfield_10201: "prod",
        customfield_10202: textToAdfDocument("Ships the fix."),
        description: textToAdfDocument("Roll back first."),
        issuetype: { id: "1" },
        labels: ["ops", "urgent"],
        priority: { id: "1" },
        project: { key: "OPS" },
        summary: "Fix the deploy",
      },
    });
  });

  it("creates a subtask under the given parent", async () => {
    const { stdout } = await harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Subtask",
      "--parent", "OPS-100",
      "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({ id: "10001", issueKey: "OPS-101", issueType: "Subtask" });
    expect(requestSummary(harness.requests())[1]).toBe(`GET ${subtaskFieldsUrl}`);
    expect(jsonBody(harness.requests().at(-1))).toEqual({
      fields: {
        issuetype: { id: "3" },
        parent: { key: "OPS-100" },
        project: { key: "OPS" },
        summary: "Fix the deploy",
      },
    });
  });

  it("assigns the new issue to the connected account, attaches files, and prints a human summary", async () => {
    const notesPath = join(harness.home, "notes.txt");
    await writeFile(notesPath, "hello", "utf8");
    const searchUrl = `${TEST_REST_ROOT}/user/assignable/search?issueKey=OPS-101&accountId=account-me&maxResults=1000`;
    harness.on("GET", searchUrl, () => jsonResponse([currentUser]));
    harness.on("POST", attachmentsUrl, () => jsonResponse([
      { id: "30001", filename: "notes.txt", mimeType: "text/plain", size: 5 },
    ]));

    const { stderr, stdout } = await harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Task",
      "--assign-me",
      "--file", notesPath,
    ]);

    expect(stdout).toBe("Created OPS-101 (Task).\nAssigned to Current User.\nAttached: notes.txt.\n");
    expect(stderr).toBe("");
    expect(requestSummary(harness.requests())).toEqual([
      `GET ${issueTypesUrl}`,
      `GET ${taskFieldsUrl}`,
      `POST ${createUrl}`,
      `GET ${myselfUrl}`,
      `GET ${searchUrl}`,
      `PUT ${assigneeUrl}`,
      `POST ${attachmentsUrl}`,
    ]);
    expect(jsonBody(harness.requests()[5])).toEqual({ accountId: "account-me" });
    expect(uploadedFileNames(harness.requests()[6])).toEqual(["notes.txt"]);
  });

  it("assigns by display-name query and reports how the assignee was resolved", async () => {
    const searchUrl = `${TEST_REST_ROOT}/user/assignable/search?issueKey=OPS-101&query=Fred+Example&maxResults=1000`;
    harness.on("GET", searchUrl, () => jsonResponse([
      { accountId: "account-fred", active: true, displayName: "Fred Example" },
      { accountId: "account-fred-examples", active: true, displayName: "Fred Examples" },
    ]));

    const { stdout } = await harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Task",
      "--assignee", "Fred Example",
      "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({
      assignee: { accountId: "account-fred", displayName: "Fred Example" },
      assigneeResolution: "exact",
      id: "10001",
      issueKey: "OPS-101",
      issueType: "Task",
    });
    expect(jsonBody(harness.requests().at(-1))).toEqual({ accountId: "account-fred" });
  });

  it("keeps the created issue and explains how to finish an ambiguous assignment", async () => {
    harness.on("GET", `${TEST_REST_ROOT}/user/assignable/search?issueKey=OPS-101&query=Fred&maxResults=1000`, () => {
      return jsonResponse([
        { accountId: "account-fred-a", active: true, displayName: "Fred Alpha" },
        { accountId: "account-fred-b", active: true, displayName: "Fred Beta" },
      ]);
    });

    const { stderr, stdout } = await harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Task",
      "--assignee", "Fred",
    ]);

    expect(stdout).toBe("Created OPS-101 (Task).\n");
    expect(stderr).toBe(
      'Warning: Jira issue OPS-101 was created, but the assignee could not be set: Multiple active assignable Jira users match "Fred"; no assignment was changed. Run `jira assign OPS-101 --account-id <account-id>` after inspecting the candidates with `jira assign OPS-101 --to "<name>"`.\n',
    );
    expect(requestSummary(harness.requests())).not.toContain(`PUT ${assigneeUrl}`);
  });

  it("warns instead of assigning when the connected account is inactive", async () => {
    harness.on("GET", myselfUrl, () => jsonResponse({ ...currentUser, active: false }));

    const { stderr, stdout } = await harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Task",
      "--assign-me",
      "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({ id: "10001", issueKey: "OPS-101", issueType: "Task" });
    expect(stderr).toBe(
      "Warning: Jira issue OPS-101 was created, but the assignee could not be set: The current Jira user is inactive; no assignment was changed.\n",
    );
    expect(requestSummary(harness.requests()).at(-1)).toBe(`GET ${myselfUrl}`);
  });

  it("keeps the created issue and warns without the response body when the upload fails", async () => {
    const notesPath = join(harness.home, "notes.txt");
    await writeFile(notesPath, "hello", "utf8");
    harness.on("POST", attachmentsUrl, () => new Response("upload failed: internal detail", { status: 500 }));

    const { stderr, stdout } = await harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Task",
      "--file", notesPath,
      "--json",
    ]);

    expect(JSON.parse(stdout)).toEqual({ id: "10001", issueKey: "OPS-101", issueType: "Task" });
    expect(stderr).toBe(
      "Warning: Jira issue OPS-101 was created, but attachments could not be uploaded: Attachment upload to OPS-101 failed. (HTTP 500)\n",
    );
  });

  it("rejects --assign-me combined with --assignee before calling Jira", async () => {
    await expect(harness.run(addCreateCommand, [
      ...createArgs,
      "--type", "Task",
      "--assign-me",
      "--assignee", "Fred",
    ])).rejects.toThrow("--assign-me and --assignee cannot be combined.");
    expect(harness.requests()).toEqual([]);
  });

  it("rejects blank --type and --assignee values before calling Jira", async () => {
    await expect(harness.run(addCreateCommand, [...createArgs, "--type", "  "])).rejects.toThrow(
      "required option '--type <name>'",
    );
    await expect(harness.run(addCreateCommand, [...createArgs, "--type", "Task", "--assignee", " "])).rejects.toThrow(
      "required option '--assignee <name-or-query>'",
    );
    expect(harness.requests()).toEqual([]);
  });
});
