import { describe, expect, it } from "vitest";

import {
  formatConnectionStatus,
  formatIssueDetail,
  formatIssueLinks,
  formatIssueTransitions,
  formatIssues,
  formatJiraAttachmentEmbed,
  formatJiraAttachmentsUploaded,
  formatJiraCurrentUserProfile,
  formatJiraIssueCommentAdded,
  formatJiraIssueCommentDeleted,
  formatJiraIssueCreated,
  formatJiraIssueDescriptionUpdated,
  formatJiraIssueSummaryUpdated,
  formatCustomFieldRows,
  formatCustomFieldDiscovery,
  formatPinnedCustomFields,
  formatPinnedCustomFieldHint,
} from "../../src/format.js";
import type {
  JiraConnectionStatus,
  JiraCurrentUserProfile,
  JiraIssueDetail,
  JiraIssueRemoteLink,
  JiraIssueSummary,
  JiraIssueTransition,
} from "../../src/types.js";

describe("CLI text formatters", () => {
  it("formats connection status without token values", () => {
    const status: JiraConnectionStatus = {
      authMode: "oauth",
      baseUrl: "https://api.atlassian.com/ex/jira/cloud-1",
      connected: true,
      cloudId: "cloud-1",
      cloudName: "Example Jira",
      email: null,
      siteUrl: null,
      usable: true,
    };

    expect(formatConnectionStatus(status)).toBe("Connected to Example Jira (cloud-1)");
    expect(formatConnectionStatus({ ...status, usable: false })).toBe(
      "Connected to Example Jira (cloud-1) (refresh required)",
    );
    expect(
      formatConnectionStatus({
        authMode: null,
        baseUrl: null,
        connected: false,
        cloudId: null,
        cloudName: null,
        email: null,
        siteUrl: null,
        usable: false,
      }),
    ).toBe("Not connected to Jira.");
  });

  it("formats API token status with the account and base URL, never the credential", () => {
    const status: JiraConnectionStatus = {
      authMode: "api-token",
      baseUrl: "https://acme.atlassian.net",
      connected: true,
      cloudId: "acme.atlassian.net",
      cloudName: "acme.atlassian.net",
      email: "fred@example.com",
      siteUrl: "https://acme.atlassian.net",
      usable: true,
    };

    expect(formatConnectionStatus(status)).toBe(
      [
        "Connected to acme.atlassian.net with an Atlassian API token as fred@example.com",
        "Base URL: https://acme.atlassian.net",
      ].join("\n"),
    );
    expect(formatConnectionStatus({ ...status, email: null })).toContain(
      "Connected to acme.atlassian.net with an Atlassian API token\n",
    );
  });

  it("formats issue lists for terminal use", () => {
    const issues: readonly JiraIssueSummary[] = [
      {
        assigneeDisplayName: "Current User",
        issueType: "Bug",
        key: "OPS-123",
        priority: "High",
        status: "In Progress",
        statusCategory: "In Progress",
        summary: "Stabilize deployment",
        updated: "2026-05-01T08:20:00.000+0000",
      },
    ];

    expect(formatIssues(issues)).toContain("OPS-123");
    expect(formatIssues([])).toBe("No Jira issues found.");
  });

  it("formats connected Jira account profiles including private email", () => {
    const profile: JiraCurrentUserProfile = {
      accountId: "account-1",
      active: true,
      displayName: "Current User",
      emailAddress: "current.user@example.com",
    };

    expect(formatJiraCurrentUserProfile(profile)).toBe([
      "Display name: Current User",
      "Account ID: account-1",
      "Email: current.user@example.com",
      "Status: Active",
    ].join("\n"));
    expect(formatJiraCurrentUserProfile({
      ...profile,
      active: false,
      emailAddress: null,
    })).toContain("Email: Not available\nStatus: Inactive");
  });

  it("formats detail, links, and transitions", () => {
    const detail: JiraIssueDetail = {
      assigneeDisplayName: null,
      attachments: [],
      comments: [],
      descriptionAdf: null,
      descriptionText: "Deploy safely",
      images: [],
      issueType: "Task",
      key: "OPS-123",
      linkedCloneIssues: [],
      priority: null,
      status: "In Progress",
      statusCategory: "In Progress",
      summary: "Stabilize deployment",
      updated: "2026-05-01T08:20:00.000+0000",
    };
    const links: readonly JiraIssueRemoteLink[] = [
      { id: "1", relationship: "Runbook", title: "Docs", url: "https://docs.example.com" },
    ];
    const transitions: readonly JiraIssueTransition[] = [
      { id: "31", name: "Start Review", toStatus: "Review" },
    ];

    expect(formatIssueDetail(detail)).toContain("Deploy safely");
    expect(formatIssueLinks(links)).toContain("https://docs.example.com");
    expect(formatIssueTransitions(transitions)).toContain("31");
    expect(formatIssueLinks([])).toBe("No Jira remote links found.");
    expect(formatIssueTransitions([])).toBe("No Jira transitions found.");
    expect(formatIssueDetail({ ...detail, descriptionText: "" })).toContain("(no description)");
  });

  it("formats saved issue image file links", () => {
    const detail: JiraIssueDetail = {
      assigneeDisplayName: null,
      attachments: [],
      comments: [],
      descriptionAdf: null,
      descriptionText: "See attached screenshot.",
      images: [
        {
          attachmentId: "10001",
          byteLength: 8,
          filePath: "/tmp/saptools-jira/OPS-123/screenshot.png",
          fileUrl: "file:///tmp/saptools-jira/OPS-123/screenshot.png",
          filename: "screenshot.png",
          mimeType: "image/png",
          source: "description",
        },
      ],
      issueType: "Task",
      key: "OPS-123",
      linkedCloneIssues: [],
      priority: null,
      status: "In Progress",
      statusCategory: "In Progress",
      summary: "Stabilize deployment",
      updated: "2026-05-01T08:20:00.000+0000",
    };

    expect(formatIssueDetail(detail)).toContain(
      "Images:\nscreenshot.png: file:///tmp/saptools-jira/OPS-123/screenshot.png",
    );
  });

  it("formats downloaded attachment links and per-file failures", () => {
    const detail: JiraIssueDetail = {
      assigneeDisplayName: null,
      attachments: [
        {
          filename: "values.xml",
          fileUrl: "file:///tmp/values.xml",
          id: "20001",
          localPath: "/tmp/values.xml",
          mimeType: "application/xml",
          size: 20,
        },
        {
          downloadError: "Attachment download returned HTTP 404.",
          filename: "missing.xlsx",
          id: "20002",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 30,
        },
      ],
      comments: [],
      descriptionAdf: null,
      descriptionText: "",
      images: [],
      issueType: "Task",
      key: "OPS-123",
      linkedCloneIssues: [],
      priority: null,
      status: "Open",
      statusCategory: "To Do",
      summary: "Attachment output",
      updated: "2026-07-24T00:00:00.000+0000",
    };

    expect(formatIssueDetail(detail)).toContain([
      "Attachment files:",
      "values.xml: file:///tmp/values.xml",
      "missing.xlsx: Attachment download returned HTTP 404.",
    ].join("\n"));
  });

  it("formats issue content write confirmations", () => {
    expect(formatJiraIssueDescriptionUpdated("OPS-123")).toBe("Description updated on OPS-123.");
    expect(formatJiraIssueSummaryUpdated("OPS-123")).toBe("Summary updated on OPS-123.");
    expect(formatJiraIssueCommentAdded("OPS-123")).toBe("Comment added to OPS-123.");
    expect(formatJiraIssueCommentDeleted("OPS-123", "10098", "/private/backups/10098.json"))
      .toBe("Deleted comment 10098 on OPS-123. Backup saved to /private/backups/10098.json");
  });
});

  it("formats custom field discovery, pinned fields, and hints", () => {
    const field = { id: "customfield_10101", key: "customfield_10101", name: "Custom text A", custom: true, orderable: true, navigable: true, searchable: true, clauseNames: ["Custom text A"], schema: { type: "string", items: null, custom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea", customId: 10101 } };
    const config = { version: 1 as const, cloudId: "cloud-1", cloudName: "Example", updatedAt: "2026-07-02T00:00:00.000Z", fields: [{ id: field.id, name: field.name, schema: field.schema }] };
    const snapshot = { version: 1 as const, cloudId: "cloud-1", cloudName: "Example", discoveredAt: "2026-07-02T00:00:00.000Z", fetched: 1, totalFromApi: 1, fields: [field] };
    expect(formatCustomFieldRows([field])).toContain("textarea");
    expect(formatCustomFieldRows([])).toBe("No matching Jira custom fields found.");
    expect(formatCustomFieldDiscovery(snapshot, [])).toContain("Matches: 0");
    expect(formatPinnedCustomFields(config)).toBe("Custom text A");
    expect(formatPinnedCustomFields(null)).toBe("No pinned Jira custom fields.");
    expect(formatPinnedCustomFieldHint(config)).toContain("Custom text A");
    expect(formatPinnedCustomFieldHint(null)).toBe("");
  });

describe("CLI text formatter fallbacks", () => {
  it("formats issue creation, upload, and inline embed confirmations", () => {
    expect(formatJiraIssueCreated({ issueType: "Task", key: "OPS-1" }, null)).toBe("Created OPS-1 (Task).");
    expect(formatJiraIssueCreated(
      { issueType: "Bug", key: "OPS-2" },
      { assignee: { displayName: "Fred Example" } },
      [{ filename: "notes.txt" }, { filename: "shot.png" }],
    )).toBe("Created OPS-2 (Bug).\nAssigned to Fred Example.\nAttached: notes.txt, shot.png.");
    expect(formatJiraAttachmentsUploaded("OPS-1", [
      { filename: "notes.txt", id: "1", mimeType: "text/plain", size: 5 },
      { filename: "shot.png", id: "2", mimeType: "image/png", size: 8 },
    ])).toBe("Uploaded to OPS-1: notes.txt, shot.png");
    expect(formatJiraAttachmentEmbed({ resolved: false, target: "comment" })).toBe(
      "Inline embed into the comment was not attempted: could not resolve a Media Services id (undocumented Jira behavior; not guaranteed to work).",
    );
    expect(formatJiraAttachmentEmbed({ resolved: false, target: "description", warning: "No attachment was uploaded." }))
      .toBe("Inline embed into the description was not attempted: No attachment was uploaded.");
    expect(formatJiraAttachmentEmbed({ resolved: true, target: "comment" })).toBe("Embedded inline in a new comment (id unknown).");
    expect(formatJiraAttachmentEmbed({ resolved: true, target: "description" })).toBe("Embedded inline, appended to the description.");
  });

  it("uses placeholders when the status, priority, or attachment details are missing", () => {
    const status: JiraConnectionStatus = {
      authMode: "oauth",
      baseUrl: null,
      connected: true,
      cloudId: null,
      cloudName: null,
      email: null,
      siteUrl: null,
      usable: true,
    };
    const detail: JiraIssueDetail = {
      assigneeDisplayName: null,
      attachments: [{ filename: "pending.bin", id: "20003", mimeType: "application/octet-stream", size: 1 }],
      comments: [],
      descriptionAdf: null,
      descriptionText: "Pending download",
      images: [],
      issueType: "Task",
      key: "OPS-1",
      linkedCloneIssues: [],
      priority: null,
      status: "Open",
      statusCategory: "To Do",
      summary: "Placeholder output",
      updated: "2026-07-24T00:00:00.000+0000",
    };
    const field = { id: "customfield_1", key: "customfield_1", name: "Team", custom: true, orderable: true, navigable: true, searchable: true, clauseNames: [], schema: { type: "string", items: null, custom: null } };

    expect(formatConnectionStatus(status)).toBe("Connected to Unknown Jira (unknown-cloud)");
    expect(formatConnectionStatus({ ...status, authMode: "api-token" })).toBe(
      "Connected to Unknown Jira with an Atlassian API token\nBase URL: unknown",
    );
    expect(formatIssues([detail])).toBe("OPS-1\t[Open]\tNo priority\tPlaceholder output");
    expect(formatIssueDetail(detail)).not.toContain("Attachment files:");
    expect(formatCustomFieldDiscovery({
      version: 1,
      cloudId: "cloud-1",
      cloudName: "Example",
      discoveredAt: "2026-07-02T00:00:00.000Z",
      fetched: 1,
      totalFromApi: 1,
      fields: [field],
    }, [field])).toBe("Discovered 1 Jira custom fields for Example (cloud-1).\ncustomfield_1\tTeam\tstring\t");
  });
});
