import { describe, expect, it } from "vitest";

import {
  describeEventType,
  formatBytes,
  formatCpu,
  formatCrashReport,
  formatEventLine,
  formatEventsReport,
  formatRelativeTime,
  formatSpaceEventLine,
  formatSpaceEventsReport,
  formatSshStatusReport,
  formatStatusReport,
  formatUptime,
} from "../../src/format.js";
import type {
  AppHealth,
  CfEntityRef,
  CrashSummary,
  SpaceCrashSummary,
  SshStatus,
} from "../../src/types.js";

import { makeEvent } from "./factories.js";

const NOW = new Date("2026-05-22T12:00:00.000Z");

describe("describeEventType", () => {
  it("returns a friendly label for known types", () => {
    expect(describeEventType("audit.app.ssh-authorized")).toBe("SSH session authorized");
  });

  it("returns the raw type for unknown types", () => {
    expect(describeEventType("audit.app.something")).toBe("audit.app.something");
  });
});

describe("formatUptime", () => {
  it("returns a dash for missing or non-positive values", () => {
    expect(formatUptime(undefined)).toBe("-");
    expect(formatUptime(0)).toBe("-");
  });

  it("formats minutes, hours, and days", () => {
    expect(formatUptime(90)).toBe("1m");
    expect(formatUptime(3_660)).toBe("1h 1m");
    expect(formatUptime(90_000)).toBe("1d 1h");
  });
});

describe("formatBytes", () => {
  it("returns a dash for missing or negative values", () => {
    expect(formatBytes(undefined)).toBe("-");
    expect(formatBytes(-1)).toBe("-");
  });

  it("formats byte and binary units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
  });
});

describe("formatCpu", () => {
  it("returns a dash when undefined", () => {
    expect(formatCpu(undefined)).toBe("-");
  });

  it("formats a fraction as a percentage", () => {
    expect(formatCpu(0.124)).toBe("12.4%");
  });
});

describe("formatRelativeTime", () => {
  it("returns 'unknown' for an unparseable timestamp", () => {
    expect(formatRelativeTime("not-a-date", NOW)).toBe("unknown");
  });

  it("describes recent and older timestamps", () => {
    expect(formatRelativeTime("2026-05-22T11:59:30.000Z", NOW)).toBe("just now");
    expect(formatRelativeTime("2026-05-22T11:30:00.000Z", NOW)).toBe("30m ago");
    expect(formatRelativeTime("2026-05-22T09:00:00.000Z", NOW)).toBe("3h ago");
    expect(formatRelativeTime("2026-05-19T12:00:00.000Z", NOW)).toBe("3d ago");
  });
});

describe("formatEventsReport / formatEventLine", () => {
  it("reports when there are no events", () => {
    expect(formatEventsReport("orders-srv", [], NOW)).toBe("No audit events found for orders-srv.");
  });

  it("renders a header and one line per event", () => {
    const report = formatEventsReport("orders-srv", [makeEvent({ type: "audit.app.start" })], NOW);
    expect(report).toContain("Audit events for orders-srv (1):");
    expect(report).toContain("App started");
    expect(report).toContain("user@example.com");
  });

  it("falls back to a placeholder when the actor is unknown", () => {
    const line = formatEventLine(makeEvent({ actor: { guid: "", type: "", name: "" } }), NOW);
    expect(line).toContain("(unknown actor)");
  });
});

describe("formatSpaceEventsReport / formatSpaceEventLine", () => {
  it("reports when the space has no events", () => {
    expect(formatSpaceEventsReport("ap10/demo-org/dev", [], NOW)).toBe(
      "No audit events found for space ap10/demo-org/dev.",
    );
  });

  it("renders a header and one line per event, including the target app", () => {
    const report = formatSpaceEventsReport(
      "ap10/demo-org/dev",
      [
        makeEvent({ type: "audit.app.crash", createdAt: "2026-05-22T11:00:00.000Z" }),
        makeEvent({
          type: "audit.app.stop",
          createdAt: "2026-05-22T10:00:00.000Z",
          target: { guid: "t-2", type: "app", name: "billing-srv" },
        }),
      ],
      NOW,
    );
    const lines = report.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("Audit events for space ap10/demo-org/dev (2):");
    expect(lines[1]).toMatch(
      /^ {2}2026-05-22T11:00:00\.000Z\s+1h ago\s+App crashed\s+orders-srv\s+user@example\.com$/,
    );
    expect(lines[2]).toMatch(
      /^ {2}2026-05-22T10:00:00\.000Z\s+2h ago\s+App stopped\s+billing-srv\s+user@example\.com$/,
    );
  });

  it("labels the target by name, then type, then GUID, and finally as unknown", () => {
    const lineFor = (target: CfEntityRef) => formatSpaceEventLine(makeEvent({ target }), NOW);
    expect(lineFor({ guid: "t-1", type: "space", name: "" })).toMatch(
      /App started\s+space\s+user@example\.com$/,
    );
    expect(lineFor({ guid: "t-1", type: "", name: "" })).toMatch(/App started\s+t-1\s+user@example\.com$/);
    expect(lineFor({ guid: "", type: "", name: "" })).toMatch(
      /App started\s+\(unknown target\)\s+user@example\.com$/,
    );
  });

  it("falls back from the actor name to its type, then to a placeholder", () => {
    const lineFor = (actor: CfEntityRef) => formatSpaceEventLine(makeEvent({ actor }), NOW);
    expect(lineFor({ guid: "a-1", type: "system", name: "" })).toMatch(/orders-srv\s+system$/);
    expect(lineFor({ guid: "", type: "", name: "" })).toMatch(/orders-srv\s+\(unknown actor\)$/);
  });
});

describe("formatSshStatusReport", () => {
  it("renders enabled status with sessions and denied attempts", () => {
    const status: SshStatus = {
      appName: "orders-srv",
      sshEnabled: true,
      sshReason: "",
      sessions: [
        { actor: "user@example.com", authorizedAt: "2026-05-22T11:50:00.000Z", likelyActive: true },
      ],
      deniedAttempts: [makeEvent({ type: "audit.app.ssh-unauthorized" })],
      activeSessionCount: 1,
    };
    const report = formatSshStatusReport(status, NOW);
    expect(report).toContain("SSH enabled:            yes");
    expect(report).toContain("[active]");
    expect(report).toContain("Denied SSH attempts: 1");
    expect(report).toContain("inferred from recent ssh-authorized");
  });

  it("shows the disabled reason when SSH is off", () => {
    const status: SshStatus = {
      appName: "orders-srv",
      sshEnabled: false,
      sshReason: "Disabled for the space",
      sessions: [],
      deniedAttempts: [],
      activeSessionCount: 0,
    };
    const report = formatSshStatusReport(status, NOW);
    expect(report).toContain("SSH enabled:            no");
    expect(report).toContain("Disabled reason:        Disabled for the space");
  });

  it("tags older sessions as past and names an unnamed denied actor by its type", () => {
    const status: SshStatus = {
      appName: "orders-srv",
      sshEnabled: true,
      sshReason: "",
      sessions: [
        { actor: "user@example.com", authorizedAt: "2026-05-20T09:00:00.000Z", likelyActive: false },
      ],
      deniedAttempts: [
        makeEvent({
          type: "audit.app.ssh-unauthorized",
          createdAt: "2026-05-22T11:00:00.000Z",
          actor: { guid: "actor-9", type: "user", name: "" },
        }),
      ],
      activeSessionCount: 0,
    };
    const lines = formatSshStatusReport(status, NOW).split("\n");
    expect(lines).toContain(
      `    [past]    ${"user@example.com".padEnd(30)}  authorized 2026-05-20T09:00:00.000Z (2d ago)`,
    );
    expect(lines).toContain(`    ${"user".padEnd(30)}  2026-05-22T11:00:00.000Z`);
    expect(lines).toContain("  Likely active sessions: 0");
  });
});

describe("formatCrashReport", () => {
  it("reports when there are no crashes", () => {
    const summary: CrashSummary = {
      appName: "orders-srv",
      crashCount: 0,
      lastCrashAt: undefined,
      lastCrashReason: undefined,
      crashes: [],
    };
    expect(formatCrashReport(summary, NOW)).toBe("No crashes found for orders-srv.");
  });

  it("renders a crash summary with details", () => {
    const summary: CrashSummary = {
      appName: "orders-srv",
      crashCount: 1,
      lastCrashAt: "2026-05-22T11:00:00.000Z",
      lastCrashReason: "CRASHED",
      crashes: [{ at: "2026-05-22T11:00:00.000Z", index: 0, reason: "CRASHED", exitStatus: 1 }],
    };
    const report = formatCrashReport(summary, NOW);
    expect(report).toContain("Crashes: 1");
    expect(report).toContain("Last reason: CRASHED");
    expect(report).toContain("exit 1");
  });

  it("uses placeholders for a crash without an instance index, reason, or exit status", () => {
    const summary: CrashSummary = {
      appName: "orders-srv",
      crashCount: 1,
      lastCrashAt: "2026-05-22T11:00:00.000Z",
      lastCrashReason: undefined,
      crashes: [
        { at: "2026-05-22T11:00:00.000Z", index: undefined, reason: undefined, exitStatus: undefined },
      ],
    };
    expect(formatCrashReport(summary, NOW)).toBe(
      [
        "Crash report for orders-srv",
        "",
        "  Crashes: 1",
        "  Last crash: 2026-05-22T11:00:00.000Z (1h ago)",
        "",
        "  Recent crashes:",
        "    2026-05-22T11:00:00.000Z  instance -  unknown",
      ].join("\n"),
    );
  });

  it("reports when the space has no crashes", () => {
    const summary: SpaceCrashSummary = {
      scope: "space",
      selector: "ap10/demo-org/dev",
      crashCount: 0,
      lastCrashAt: undefined,
      apps: [],
    };
    expect(formatCrashReport(summary, NOW)).toBe("No crashes found for space ap10/demo-org/dev.");
  });

  it("renders a space crash report grouped by app", () => {
    const summary: SpaceCrashSummary = {
      scope: "space",
      selector: "ap10/demo-org/dev",
      crashCount: 3,
      lastCrashAt: "2026-05-22T11:30:00.000Z",
      apps: [
        {
          appName: "billing-srv",
          crashCount: 1,
          lastCrashAt: "2026-05-22T11:30:00.000Z",
          lastCrashReason: "CRASHED",
          crashes: [{ at: "2026-05-22T11:30:00.000Z", index: 1, reason: "CRASHED", exitStatus: 137 }],
        },
        {
          appName: "orders-srv",
          crashCount: 2,
          lastCrashAt: "2026-05-22T10:00:00.000Z",
          lastCrashReason: undefined,
          crashes: [
            { at: "2026-05-22T10:00:00.000Z", index: undefined, reason: undefined, exitStatus: undefined },
            { at: "2026-05-22T09:00:00.000Z", index: 0, reason: "out of memory", exitStatus: 1 },
          ],
        },
      ],
    };
    expect(formatCrashReport(summary, NOW)).toBe(
      [
        "Crash report for space ap10/demo-org/dev",
        "",
        "  Crashes: 3",
        "  Apps affected: 2",
        "  Last crash: 2026-05-22T11:30:00.000Z (30m ago)",
        "",
        "  billing-srv (1)",
        "    2026-05-22T11:30:00.000Z  instance #1  CRASHED  exit 137",
        "  orders-srv (2)",
        "    2026-05-22T10:00:00.000Z  instance -  unknown",
        "    2026-05-22T09:00:00.000Z  instance #0  out of memory  exit 1",
      ].join("\n"),
    );
  });
});

describe("formatStatusReport", () => {
  it("renders app health with instances and the last event", () => {
    const health: AppHealth = {
      appName: "orders-srv",
      appGuid: "app-guid-1",
      requestedState: "STARTED",
      sshEnabled: true,
      instances: [
        {
          type: "web",
          index: 0,
          state: "RUNNING",
          uptimeSeconds: 3_660,
          cpu: 0.1,
          memBytes: 2048,
          memQuotaBytes: 4096,
          diskBytes: 1024,
          diskQuotaBytes: 2048,
        },
      ],
      lastEvent: makeEvent({ type: "audit.app.start" }),
    };
    const report = formatStatusReport(health, NOW);
    expect(report).toContain("App status: orders-srv");
    expect(report).toContain("Requested state: STARTED");
    expect(report).toContain("RUNNING");
    expect(report).toContain("Last event: App started");
  });

  it("handles an app with no instances and no last event", () => {
    const health: AppHealth = {
      appName: "orders-srv",
      appGuid: "app-guid-1",
      requestedState: "",
      sshEnabled: false,
      instances: [],
      lastEvent: undefined,
    };
    const report = formatStatusReport(health, NOW);
    expect(report).toContain("Requested state: unknown");
    expect(report).toContain("Last event: (none)");
  });
});
