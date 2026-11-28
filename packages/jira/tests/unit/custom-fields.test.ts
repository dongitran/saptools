// cspell:words multicheckboxes
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  customFieldSnapshotPath,
  pinnedCustomFieldsPath,
  readCustomFieldSnapshot,
  readPinnedCustomFields,
  writeCustomFieldSnapshot,
  writePinnedCustomFields,
} from "../../src/custom-field-store.js";
import {
  buildIssueFieldUpdate,
  collectFieldValueInputs,
  parseFieldAssignment,
  parseFieldFileAssignment,
  resolveAllowedFieldOptionValue,
} from "../../src/custom-field-values.js";
import {
  createCustomFieldSnapshot,
  customFieldTypeSuffix,
  normalizeFieldSchema,
  searchCustomFields,
} from "../../src/custom-fields.js";
import type { JiraIssueEditableField } from "../../src/custom-fields.js";

const textareaField = {
  id: "customfield_10101",
  key: "customfield_10101",
  name: "Custom text A",
  custom: true,
  orderable: true,
  navigable: true,
  searchable: true,
  clauseNames: ["Custom text A"],
  schema: {
    type: "string",
    items: null,
    custom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea",
    customId: 10101,
  },
} as const;

const textfieldPinned = {
  id: "customfield_10102",
  name: "Custom text B",
  schema: {
    type: "string",
    items: null,
    custom: "com.atlassian.jira.plugin.system.customfieldtypes:textfield",
    customId: 10102,
  },
} as const;

describe("custom field helpers", () => {
  it("searches IDs, names, clause names, schema types, and custom suffixes", () => {
    const fields = [textareaField];

    expect(searchCustomFields(fields, "10101")).toHaveLength(1);
    expect(searchCustomFields(fields, "custom text a")).toHaveLength(1);
    expect(searchCustomFields(fields, "string")).toHaveLength(1);
    expect(searchCustomFields(fields, "textarea")).toHaveLength(1);
    expect(searchCustomFields(fields, "")).toHaveLength(1);
    expect(searchCustomFields(fields, "missing")).toEqual([]);
  });

  it("writes cross-platform home-relative snapshots without secrets", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "jira-fields-"));
    try {
      const snapshot = createCustomFieldSnapshot({
        cloudId: "cloud/one",
        cloudName: "Example",
        fields: [textareaField],
        totalFromApi: 1,
        now: new Date("2026-07-02T00:00:00.000Z"),
      });
      await writeCustomFieldSnapshot(snapshot, { homeDir });
      const path = customFieldSnapshotPath("cloud/one", { homeDir });

      expect(path).toBe(join(homeDir, ".saptools", "jira", "clouds", "cloud_one", "fields.json"));
      const raw = await readFile(path, "utf8");
      expect(raw).toContain("customfield_10101");
      expect(raw).not.toMatch(/accessToken|refreshToken|Authorization|clientSecret/u);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it("parses first equals and converts textarea/textfield updates after editability checks", () => {
    expect(parseFieldAssignment("Custom text B=a=b", "--field")).toEqual({
      fieldName: "Custom text B",
      value: "a=b",
    });

    const update = buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields: [{ id: textareaField.id, name: textareaField.name, schema: textareaField.schema }, textfieldPinned],
      values: [
        { fieldName: "custom TEXT a", value: "Long note" },
        { fieldName: "Custom text B", value: "One line" },
      ],
      editableFields: new Map([
        [textareaField.id, editableField(textareaField.id, textareaField.name, textareaField.schema)],
        [textfieldPinned.id, editableField(textfieldPinned.id, textfieldPinned.name, textfieldPinned.schema)],
      ]),
    });

    expect(update.fields).toEqual({
      customfield_10101: {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "Long note" }] }],
      },
      customfield_10102: "One line",
    });
  });

  it("fails before PUT when a pinned field is not editable or is repeated", () => {
    const pinnedFields = [{ id: textareaField.id, name: textareaField.name, schema: textareaField.schema }];

    expect(() => buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields,
      values: [{ fieldName: "Custom text A", value: "x" }],
      editableFields: new Map(),
    })).toThrow('Pinned field "Custom text A" is not editable on OPS-123');

    expect(() => buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields,
      values: [
        { fieldName: "Custom text A", value: "x" },
        { fieldName: "Custom text A", value: "y" },
      ],
      editableFields: new Map([[textareaField.id, editableField(textareaField.id, textareaField.name, textareaField.schema)]]),
    })).toThrow('Pinned field "Custom text A" was provided more than once.');
  });

  it("converts number, date, option, and multiselect values", () => {
    const numberPinned = pinnedField("customfield_2", "Score", "number", null, "float");
    const datePinned = pinnedField("customfield_3", "Due", "date", null, "datepicker");
    const optionPinned = pinnedField("customfield_4", "Choice", "option", null, "select");
    const multiPinned = pinnedField("customfield_5", "Choices", "array", "option", "multiselect");

    const update = buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields: [numberPinned, datePinned, optionPinned, multiPinned],
      values: [
        { fieldName: "Score", value: "4.5" },
        { fieldName: "Due", value: "2026-07-02" },
        { fieldName: "Choice", value: "Alpha" },
        { fieldName: "Choices", value: "one,two" },
      ],
      editableFields: new Map([
        [numberPinned.id, editableField(numberPinned.id, numberPinned.name, numberPinned.schema)],
        [datePinned.id, editableField(datePinned.id, datePinned.name, datePinned.schema)],
        [optionPinned.id, editableField(optionPinned.id, optionPinned.name, optionPinned.schema, [{ id: "10", value: "Alpha" }])],
        [multiPinned.id, editableField(multiPinned.id, multiPinned.name, multiPinned.schema, [{ id: "1", value: "one" }, { id: "2", value: "two" }])],
      ]),
    });

    expect(update.fields).toMatchObject({
      customfield_2: 4.5,
      customfield_3: "2026-07-02",
      customfield_4: { id: "10" },
      customfield_5: [{ id: "1" }, { id: "2" }],
    });
  });

  it("rejects malformed assignments and unsupported conversions", () => {
    expect(() => parseFieldAssignment("=value", "--field")).toThrow("non-empty field name");
    expect(() => buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields: [{ id: "customfield_x", name: "Unsupported", schema: { type: "object", items: null, custom: null } }],
      values: [{ fieldName: "Unsupported", value: "x" }],
      editableFields: new Map([["customfield_x", editableField("customfield_x", "Unsupported", { type: "object", items: null, custom: null })]]),
    })).toThrow("unsupported");
    expect(() => buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields: [{ id: "customfield_n", name: "Score", schema: { type: "number", items: null, custom: null } }],
      values: [{ fieldName: "Score", value: "nan" }],
      editableFields: new Map([["customfield_n", editableField("customfield_n", "Score", { type: "number", items: null, custom: null })]]),
    })).toThrow("finite number");
  });

  it("reads pinned custom fields and falls back to null for missing snapshots", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "jira-pinned-"));
    try {
      expect(await readCustomFieldSnapshot("cloud-1", { homeDir })).toBeNull();
      expect(await readPinnedCustomFields("cloud-1", { homeDir })).toBeNull();
      await writePinnedCustomFields({
        version: 1,
        cloudId: "cloud-1",
        cloudName: "Example",
        updatedAt: "2026-07-02T00:00:00.000Z",
        fields: [{ id: "customfield_10101", name: "Custom text A", schema: textareaField.schema }],
      }, { homeDir });

      await expect(readPinnedCustomFields("cloud-1", { homeDir })).resolves.toMatchObject({
        fields: [{ name: "Custom text A" }],
      });
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it("covers option conversion fallback and ambiguous errors", () => {
    const optionPinned = { id: "customfield_o", name: "Choice", schema: { type: "option", items: null, custom: null } };

    expect(buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields: [optionPinned],
      values: [{ fieldName: "Choice", value: "77" }],
      editableFields: new Map([["customfield_o", editableField("customfield_o", "Choice", optionPinned.schema)]]),
    }).fields).toEqual({ customfield_o: { id: "77" } });

    expect(() => buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields: [optionPinned],
      values: [{ fieldName: "Choice", value: "Alpha" }],
      editableFields: new Map([["customfield_o", editableField("customfield_o", "Choice", optionPinned.schema, [{ value: "Alpha" }, { name: "Alpha" }])]]),
    })).toThrow("ambiguous");

    expect(() => buildIssueFieldUpdate({
      issueKey: "OPS-123",
      pinnedFields: [optionPinned],
      values: [{ fieldName: "Missing", value: "x" }],
      editableFields: new Map([["customfield_o", editableField("customfield_o", "Choice", optionPinned.schema)]]),
    })).toThrow("was not found");
  });

  it("resolves an allowed field option directly by id, value, or name, shared with issue creation", () => {
    expect(resolveAllowedFieldOptionValue("High", "Priority", [{ id: "2", name: "High" }])).toEqual({ id: "2" });
    expect(resolveAllowedFieldOptionValue("77", "Choice", [])).toEqual({ id: "77" });
    expect(resolveAllowedFieldOptionValue("Alpha", "Choice", [])).toEqual({ value: "Alpha" });
    expect(() => resolveAllowedFieldOptionValue(" ", "Priority", [{ id: "2", name: "High" }])).toThrow(
      'Field "Priority" expects a non-empty option value.',
    );
    expect(() => resolveAllowedFieldOptionValue("Medium", "Priority", [{ id: "2", name: "High" }])).toThrow(
      'Field "Priority" option value is not allowed or is ambiguous.',
    );
  });

  it("normalizes missing schemas and custom type suffix fallbacks", () => {
    expect(normalizeFieldSchema(undefined)).toEqual({ custom: null, items: null, type: "any" });
    expect(customFieldTypeSuffix({ schema: { type: "array", items: "option", custom: null } })).toBe("option");
    expect(customFieldTypeSuffix({ schema: { type: "string", items: null, custom: "textfield" } })).toBe("textfield");
  });
});

describe("custom field value inputs and conversion edge cases", () => {
  it("rejects a field name that is only whitespace", () => {
    expect(() => parseFieldAssignment("   =value", "--field")).toThrow("--field must include a non-empty field name.");
  });

  it("reads --field-file values from a trimmed path after inline values and requires a path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jira-field-file-"));
    try {
      const notesPath = join(dir, "notes.txt");
      await writeFile(notesPath, "Line one\nLine two", "utf8");

      await expect(collectFieldValueInputs(["Environment=prod"], [`Release Notes= ${notesPath} `])).resolves.toEqual([
        { fieldName: "Environment", value: "prod" },
        { fieldName: "Release Notes", value: "Line one\nLine two" },
      ]);
      await expect(collectFieldValueInputs()).resolves.toEqual([]);
      await expect(parseFieldFileAssignment("Release Notes=   ", "--field-file")).rejects.toThrow(
        "--field-file must include a non-empty file path.",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("requires at least one value and refuses pinned display names that collide", () => {
    const teamA = { id: "customfield_201", name: "Team", schema: { custom: null, items: null, type: "string" } };
    const teamB = { ...teamA, id: "customfield_202", name: "team" };

    expect(() => buildIssueFieldUpdate({
      editableFields: new Map(),
      issueKey: "OPS-123",
      pinnedFields: [teamA],
      values: [],
    })).toThrow("At least one --field or --field-file value is required.");
    expect(() => buildIssueFieldUpdate({
      editableFields: new Map([
        [teamA.id, editableField(teamA.id, teamA.name, teamA.schema)],
        [teamB.id, editableField(teamB.id, teamB.name, teamB.schema)],
      ]),
      issueKey: "OPS-123",
      pinnedFields: [teamA, teamB],
      values: [{ fieldName: "Team", value: "Core" }],
    })).toThrow('Pinned field name "Team" is ambiguous. Unpin duplicate display names before updating.');
  });

  it("uses the pinned schema when edit metadata has none and splits multi-checkbox values", () => {
    const environment = pinnedField("customfield_301", "Environment", "string", null, "textfield");
    const platforms = pinnedField("customfield_302", "Platforms", "array", "string", "multicheckboxes");

    expect(buildIssueFieldUpdate({
      editableFields: new Map<string, JiraIssueEditableField>([
        [environment.id, { allowedValues: [], id: environment.id, name: environment.name, required: false, schema: null }],
        [platforms.id, editableField(platforms.id, platforms.name, platforms.schema, [
          { id: "1", value: "Web" },
          { id: "2", value: "Mobile" },
        ])],
      ]),
      issueKey: "OPS-123",
      pinnedFields: [environment, platforms],
      values: [
        { fieldName: "Environment", value: "prod" },
        { fieldName: "Platforms", value: "web, Mobile" },
      ],
    })).toEqual({
      fields: { customfield_301: "prod", customfield_302: [{ id: "1" }, { id: "2" }] },
      names: ["Environment", "Platforms"],
    });
  });

  it("answers with the option value or name when the matching option has no string id", () => {
    expect(resolveAllowedFieldOptionValue("gold", "Tier", [{ value: "Gold" }])).toEqual({ value: "Gold" });
    expect(resolveAllowedFieldOptionValue("Gold", "Tier", [{ id: 7, name: "Gold" }])).toEqual({ value: "Gold" });
    expect(resolveAllowedFieldOptionValue("Gold", "Tier", ["Gold", null, { id: "3", value: "Gold" }])).toEqual({ id: "3" });
  });
});

describe("custom field snapshot store", () => {
  it("stamps and sorts a snapshot, reads it back, and ignores files with an unexpected shape", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "jira-snapshot-"));
    vi.useFakeTimers({ now: new Date("2026-07-02T00:00:00.000Z"), toFake: ["Date"] });
    try {
      const snapshot = createCustomFieldSnapshot({
        cloudId: "cloud-1",
        cloudName: "Example",
        fields: [
          { ...textareaField, id: "customfield_9", key: "customfield_9", name: "Zeta" },
          { ...textareaField, id: "customfield_2", key: "customfield_2", name: "Alpha" },
          { ...textareaField, id: "customfield_1", key: "customfield_1", name: "Alpha", schema: { custom: null, items: null, type: "string" } },
        ],
        totalFromApi: 3,
      });
      vi.useRealTimers();

      expect(snapshot.discoveredAt).toBe("2026-07-02T00:00:00.000Z");
      expect(snapshot.fields.map((field) => field.id)).toEqual(["customfield_1", "customfield_2", "customfield_9"]);

      await writeCustomFieldSnapshot(snapshot, { homeDir });
      await expect(readCustomFieldSnapshot("cloud-1", { homeDir })).resolves.toEqual(snapshot);

      await writeFile(customFieldSnapshotPath("cloud-1", { homeDir }), JSON.stringify({ ...snapshot, version: 2 }), "utf8");
      await writeFile(pinnedCustomFieldsPath("cloud-1", { homeDir }), JSON.stringify({ version: 1, fields: "none" }), "utf8");
      await expect(readCustomFieldSnapshot("cloud-1", { homeDir })).resolves.toBeNull();
      await expect(readPinnedCustomFields("cloud-1", { homeDir })).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
      await rm(homeDir, { recursive: true, force: true });
    }
  });
});

function pinnedField(id: string, name: string, type: string, items: string | null, suffix: string) {
  return {
    id,
    name,
    schema: {
      type,
      items,
      custom: `com.atlassian.jira.plugin.system.customfieldtypes:${suffix}`,
    },
  };
}

function editableField(
  id: string,
  name: string,
  schema: { readonly type: string; readonly items: string | null; readonly custom: string | null; readonly customId?: number },
  allowedValues: readonly unknown[] = [],
) {
  return { id, name, required: false, allowedValues, schema };
}
