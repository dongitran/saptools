import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFileSecretVault, createKeyringSecretVault } from "../../src/credentials/secret-vault.js";

const keyring = vi.hoisted(() => ({
  deletePassword: vi.fn<(serviceName: string, profileName: string) => boolean>(),
}));

vi.mock("@napi-rs/keyring", () => ({
  Entry: class Entry {
    public constructor(
      private readonly serviceName: string,
      private readonly profileName: string,
    ) {}

    public deletePassword(): boolean {
      return keyring.deletePassword(this.serviceName, this.profileName);
    }
  },
}));

const legacyServiceName = ["saptools", "sharepoint-excel"].join("-");

describe("keyring secret deletion", () => {
  beforeEach(() => {
    keyring.deletePassword.mockReset();
  });

  it("treats a not-found keyring failure as already deleted for both service names", async (): Promise<void> => {
    keyring.deletePassword.mockImplementation(() => {
      throw new Error("Platform secure storage failure: Element not found. (os error 1168)");
    });

    await expect(createKeyringSecretVault().deleteSecret("demo")).resolves.toBeUndefined();
    expect(keyring.deletePassword.mock.calls).toEqual([
      ["sharepoint-excel", "demo"],
      [legacyServiceName, "demo"],
    ]);
  });

  it("propagates other keyring failures without touching the legacy entry", async (): Promise<void> => {
    const failure = new Error("Platform secure storage failure: the collection is locked");
    keyring.deletePassword.mockImplementation(() => {
      throw failure;
    });

    await expect(createKeyringSecretVault().deleteSecret("demo")).rejects.toBe(failure);
    expect(keyring.deletePassword.mock.calls).toEqual([["sharepoint-excel", "demo"]]);
  });
});

describe("file secret vault with unexpected file contents", () => {
  let dir = "";
  let secretsPath = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sharepoint-excel-vault-"));
    secretsPath = join(dir, "secrets.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("ignores a secrets file with an unknown version", async (): Promise<void> => {
    await writeFile(secretsPath, JSON.stringify({ version: 2, entries: { demo: "secret" } }));

    await expect(createFileSecretVault(secretsPath).getSecret("demo")).resolves.toBeUndefined();
  });

  it("skips entries whose secret is not a string", async (): Promise<void> => {
    await writeFile(secretsPath, JSON.stringify({ version: 1, entries: { demo: "secret", broken: 42 } }));
    const vault = createFileSecretVault(secretsPath);

    await expect(vault.getSecret("demo")).resolves.toBe("secret");
    await expect(vault.getSecret("broken")).resolves.toBeUndefined();
  });

  it("refuses to read or overwrite a corrupt secrets file", async (): Promise<void> => {
    await writeFile(secretsPath, "{ not json");
    const vault = createFileSecretVault(secretsPath);

    await expect(vault.getSecret("demo")).rejects.toThrow(SyntaxError);
    await expect(vault.setSecret("demo", "secret")).rejects.toThrow(SyntaxError);
    await expect(readFile(secretsPath, "utf8")).resolves.toBe("{ not json");
  });
});
