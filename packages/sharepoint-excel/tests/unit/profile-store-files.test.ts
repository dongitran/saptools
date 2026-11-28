import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createProfileStore, removeProfile, upsertProfile } from "../../src/credentials/profile-store.js";
import type { UpsertProfileInput } from "../../src/credentials/profile-store.js";
import type { SecretVault } from "../../src/credentials/secret-vault.js";
import type { StoredProfile } from "../../src/types.js";

function memoryVault(): SecretVault & { readonly deleted: string[] } {
  const values = new Map<string, string>();
  const deleted: string[] = [];
  return {
    deleted,
    async getSecret(profileName: string): Promise<string | undefined> {
      return values.get(profileName);
    },
    async setSecret(profileName: string, secret: string): Promise<void> {
      values.set(profileName, secret);
    },
    async deleteSecret(profileName: string): Promise<void> {
      deleted.push(profileName);
      values.delete(profileName);
    },
  };
}

const validProfile: StoredProfile = {
  name: "finance",
  tenantId: "tenant",
  clientId: "client",
  site: "contoso.sharepoint.example/sites/finance",
  drive: "Documents",
  secretStore: "keyring",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("profile store file handling", () => {
  let dir = "";
  let profilesPath = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sharepoint-excel-profiles-"));
    profilesPath = join(dir, "profiles.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("drops malformed profile entries and keeps valid ones", async (): Promise<void> => {
    const withoutDrive = { ...validProfile, name: "ops", drive: 7 };
    await writeFile(
      profilesPath,
      JSON.stringify({
        version: 1,
        profiles: [
          validProfile,
          null,
          "default",
          { ...validProfile, name: "no-site", site: 42 },
          { ...validProfile, name: "plain", secretStore: "plaintext" },
          withoutDrive,
        ],
      }),
    );

    const profiles = await createProfileStore(profilesPath).readProfiles();

    expect(profiles).toEqual([
      validProfile,
      {
        name: "ops",
        tenantId: "tenant",
        clientId: "client",
        site: "contoso.sharepoint.example/sites/finance",
        secretStore: "keyring",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
  });

  it("treats an unknown profile file layout as empty", async (): Promise<void> => {
    const store = createProfileStore(profilesPath);

    await writeFile(profilesPath, JSON.stringify({ version: 2, profiles: [validProfile] }));
    await expect(store.readProfiles()).resolves.toEqual([]);

    await writeFile(profilesPath, JSON.stringify({ version: 1, profiles: { finance: validProfile } }));
    await expect(store.readProfiles()).resolves.toEqual([]);
  });

  it("propagates a corrupt profiles file instead of treating it as empty", async (): Promise<void> => {
    await writeFile(profilesPath, "{ not json");

    await expect(createProfileStore(profilesPath).readProfiles()).rejects.toThrow(SyntaxError);
  });
});

describe("profile upsert and removal", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sharepoint-excel-profiles-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("replaces an existing profile in place when saving the same name again", async (): Promise<void> => {
    const store = createProfileStore(join(dir, "profiles.json"));
    const vault = memoryVault();
    const base: Pick<UpsertProfileInput, "clientId" | "site" | "secretStore"> = {
      clientId: "client",
      site: "contoso.sharepoint.example/sites/finance",
      secretStore: "file",
    };
    await upsertProfile(store, vault, { ...base, name: "finance", tenantId: "tenant-1", clientSecret: "secret-1" });
    await upsertProfile(store, vault, { ...base, name: "ops", tenantId: "tenant-ops", clientSecret: "secret-ops" });

    await upsertProfile(store, vault, { ...base, name: "finance", tenantId: "tenant-2", clientSecret: "secret-2" });

    const profiles = await store.readProfiles();
    expect(profiles.map((profile) => [profile.name, profile.tenantId])).toEqual([
      ["finance", "tenant-2"],
      ["ops", "tenant-ops"],
    ]);
    await expect(vault.getSecret("finance")).resolves.toBe("secret-2");
  });

  it("returns false for an unknown profile but still clears its stored secret", async (): Promise<void> => {
    const store = createProfileStore(join(dir, "profiles.json"));
    const vault = memoryVault();
    await upsertProfile(store, vault, {
      name: "finance",
      tenantId: "tenant",
      clientId: "client",
      clientSecret: "secret",
      site: "contoso.sharepoint.example/sites/finance",
      secretStore: "file",
    });
    await vault.setSecret("ghost", "stale-secret");

    await expect(removeProfile(store, vault, "ghost")).resolves.toBe(false);

    expect(vault.deleted).toEqual(["ghost"]);
    await expect(vault.getSecret("ghost")).resolves.toBeUndefined();
    expect((await store.readProfiles()).map((profile) => profile.name)).toEqual(["finance"]);
  });
});
