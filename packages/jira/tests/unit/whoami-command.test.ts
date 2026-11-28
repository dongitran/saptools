import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writePinnedCustomFields } from "../../src/custom-field-store.js";
import { addWhoamiCommand } from "../../src/whoami-command.js";

import {
  createCliHarness,
  jsonResponse,
  OAUTH_ARGS,
  requestSummary,
  TEST_AUTHORIZATION,
  TEST_CLOUD_ID,
  TEST_REST_ROOT,
  type CliHarness,
} from "./fixtures/cli-harness.js";

const profile = {
  accountId: "account-me",
  active: true,
  displayName: "Current User",
  emailAddress: "current.user@example.com",
};
const humanProfile = [
  "Display name: Current User",
  "Account ID: account-me",
  "Email: current.user@example.com",
  "Status: Active",
].join("\n");

let harness: CliHarness;

beforeEach(async () => {
  harness = await createCliHarness();
  harness.on("GET", `${TEST_REST_ROOT}/myself`, () => jsonResponse(profile));
});

afterEach(async () => {
  await harness.cleanup();
});

describe("jira whoami", () => {
  it("prints the connected profile as JSON using the stored OAuth credential", async () => {
    const { stderr, stdout } = await harness.run(addWhoamiCommand, [...OAUTH_ARGS, "whoami", "--json"]);

    expect(JSON.parse(stdout)).toEqual(profile);
    expect(stderr).toBe("");
    expect(requestSummary(harness.requests())).toEqual([`GET ${TEST_REST_ROOT}/myself`]);
    expect(harness.requests()[0]?.headers.get("authorization")).toBe(TEST_AUTHORIZATION);
  });

  it("appends the pinned custom field hint to human output unless --no-hints is set", async () => {
    await writePinnedCustomFields({
      cloudId: TEST_CLOUD_ID,
      cloudName: "CLI Test Jira",
      fields: [{ id: "customfield_10016", name: "Story Points", schema: { custom: null, items: null, type: "number" } }],
      updatedAt: "2026-07-02T00:00:00.000Z",
      version: 1,
    }, { homeDir: harness.home });

    const withHint = await harness.run(addWhoamiCommand, [...OAUTH_ARGS, "whoami"]);
    const withoutHint = await harness.run(addWhoamiCommand, [...OAUTH_ARGS, "--no-hints", "whoami"]);

    expect(withHint.stdout).toBe(
      `${humanProfile}\n\nUpdatable custom fields: Story Points. Use: jira fields update <KEY> --field 'FIELD NAME=value'\n`,
    );
    expect(withoutHint.stdout).toBe(`${humanProfile}\n`);
  });

  it("prints plain human output when no custom fields are pinned for the cloud", async () => {
    const { stdout } = await harness.run(addWhoamiCommand, [...OAUTH_ARGS, "whoami"]);

    expect(stdout).toBe(`${humanProfile}\n`);
  });

  it("sends requests to SAPTOOLS_JIRA_API_ROOT when --api-root is not given", async () => {
    vi.stubEnv("SAPTOOLS_JIRA_API_ROOT", "https://env-root.example.test/ex/jira/");
    harness.on("GET", `https://env-root.example.test/ex/jira/${TEST_CLOUD_ID}/rest/api/3/myself`, () => {
      return jsonResponse(profile);
    });

    const { stdout } = await harness.run(addWhoamiCommand, ["--auth", "oauth", "whoami", "--json"]);

    expect(JSON.parse(stdout)).toEqual(profile);
    expect(requestSummary(harness.requests())).toEqual([
      `GET https://env-root.example.test/ex/jira/${TEST_CLOUD_ID}/rest/api/3/myself`,
    ]);
  });
});
