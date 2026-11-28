import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveRuntime } from "../../src/config/resolve.js";
import { createProfileStore, upsertProfile } from "../../src/credentials/profile-store.js";
import type { ProfileStore } from "../../src/credentials/profile-store.js";
import { createFileSecretVault } from "../../src/credentials/secret-vault.js";
import type { SecretVault } from "../../src/credentials/secret-vault.js";
import type { StoredProfile } from "../../src/types.js";
import {
  ENV_CLIENT_ID,
  ENV_CLIENT_SECRET,
  ENV_DRIVE,
  ENV_HOME,
  ENV_PROFILE,
  ENV_SITE,
  ENV_TENANT,
  FALLBACK_ENV_CLIENT_ID,
  FALLBACK_ENV_CLIENT_SECRET,
  FALLBACK_ENV_DRIVE,
  FALLBACK_ENV_SITE,
  FALLBACK_ENV_TENANT,
} from "../../src/types.js";

const keyringPasswords = vi.hoisted(() => new Map<string, string>());

vi.mock("@napi-rs/keyring", () => ({
  Entry: class Entry {
    private readonly key: string;

    public constructor(serviceName: string, profileName: string) {
      this.key = `${serviceName}:${profileName}`;
    }

    public getPassword(): string | null {
      return keyringPasswords.get(this.key) ?? null;
    }
  },
}));

function profile(overrides: Partial<StoredProfile> = {}): StoredProfile {
  return {
    name: "finance",
    tenantId: "profile-tenant",
    clientId: "profile-client",
    site: "profile.sharepoint.example/sites/finance",
    secretStore: "keyring",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function storeWith(...profiles: StoredProfile[]): ProfileStore {
  return {
    readProfiles: async () => profiles,
    writeProfiles: async () => undefined,
  };
}

function fixedVault(secret: string): SecretVault & { readonly requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    async getSecret(profileName: string): Promise<string | undefined> {
      requested.push(profileName);
      return secret;
    },
    setSecret: async () => undefined,
    deleteSecret: async () => undefined,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  keyringPasswords.clear();
});

describe("resolveRuntime precedence", () => {
  it("lets explicit overrides win over env values and the stored profile", async (): Promise<void> => {
    const keyringVault = fixedVault("profile-secret");

    const runtime = await resolveRuntime({
      env: {
        [ENV_TENANT]: "env-tenant",
        [ENV_CLIENT_ID]: "env-client",
        [ENV_CLIENT_SECRET]: "env-secret",
        [ENV_SITE]: "env.sharepoint.example/sites/env",
        [ENV_DRIVE]: "EnvDrive",
      },
      overrides: {
        profile: "finance",
        tenant: "flag-tenant",
        clientId: "flag-client",
        clientSecret: "flag-secret",
        site: "https://flag.sharepoint.example/sites/flag",
        drive: "FlagDrive",
      },
      profileStore: storeWith(profile()),
      keyringVault,
    });

    expect(runtime).toEqual({
      target: {
        credentials: { tenantId: "flag-tenant", clientId: "flag-client", clientSecret: "flag-secret" },
        site: { hostname: "flag.sharepoint.example", sitePath: "sites/flag" },
      },
      drive: "FlagDrive",
      profileName: "finance",
      source: "profile",
    });
    expect(keyringVault.requested).toEqual([]);
  });

  it("reads a keyring profile's secret from the injected keyring vault only", async (): Promise<void> => {
    const keyringVault = fixedVault("keyring-secret");
    const fileVault = fixedVault("file-secret");

    const runtime = await resolveRuntime({
      env: {},
      overrides: { profile: "finance" },
      profileStore: storeWith(profile()),
      keyringVault,
      fileVault,
    });

    expect(runtime.target.credentials.clientSecret).toBe("keyring-secret");
    expect(keyringVault.requested).toEqual(["finance"]);
    expect(fileVault.requested).toEqual([]);
  });

  it("falls back to the OS keyring for keyring profiles when no vault is injected", async (): Promise<void> => {
    keyringPasswords.set("sharepoint-excel:finance", "os-keyring-secret");

    const runtime = await resolveRuntime({
      env: {},
      overrides: { profile: "finance" },
      profileStore: storeWith(profile()),
    });

    expect(runtime.target.credentials).toEqual({
      tenantId: "profile-tenant",
      clientId: "profile-client",
      clientSecret: "os-keyring-secret",
    });
  });
});

describe("resolveRuntime defaults", () => {
  let home = "";

  afterEach(async () => {
    if (home.length > 0) {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reads process.env, the profile file and the file vault under the configured home", async (): Promise<void> => {
    home = await mkdtemp(join(tmpdir(), "sharepoint-excel-home-"));
    for (const name of [
      ENV_TENANT,
      ENV_CLIENT_ID,
      ENV_CLIENT_SECRET,
      ENV_SITE,
      ENV_PROFILE,
      FALLBACK_ENV_TENANT,
      FALLBACK_ENV_CLIENT_ID,
      FALLBACK_ENV_CLIENT_SECRET,
      FALLBACK_ENV_SITE,
      FALLBACK_ENV_DRIVE,
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv(ENV_HOME, home);
    vi.stubEnv(ENV_DRIVE, "Shared Documents");
    await upsertProfile(
      createProfileStore(join(home, "profiles.json")),
      createFileSecretVault(join(home, "secrets.json")),
      {
        tenantId: "tenant",
        clientId: "client",
        clientSecret: "file-secret",
        site: "contoso.sharepoint.example/sites/finance",
        secretStore: "file",
      },
    );

    const runtime = await resolveRuntime();

    expect(runtime).toEqual({
      target: {
        credentials: { tenantId: "tenant", clientId: "client", clientSecret: "file-secret" },
        site: { hostname: "contoso.sharepoint.example", sitePath: "sites/finance" },
      },
      drive: "Shared Documents",
      profileName: "default",
      source: "profile",
    });
  });
});
