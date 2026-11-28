// cspell:words APIKEY ASKPASS PASSWD PASSWORDLESS SENDGRID apikey localappdata pathext windir
import { describe, expect, it } from "vitest";

import { isSecretVariableName, tunnelProcessEnv } from "../../src/tunnel/environment.js";

describe("isSecretVariableName", () => {
  it.each([
    "GITHUB_TOKEN",
    "NPM_TOKEN",
    "AWS_SESSION_TOKEN",
    "github_token",
    "npmAuthToken",
    "CLIENT_SECRET",
    "AWS_SECRET_ACCESS_KEY",
    "DB_PASSWORD",
    "DB_PASSWD",
    "SMTP_PASS",
    "GPG_PASSPHRASE",
    "OPENAI_API_KEY",
    "SERVICE_API_KEYS",
    "SENDGRID_APIKEY",
    "apiKey",
    "SSH_PRIVATE_KEY",
    "AWS_ACCESS_KEY_ID",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "REGISTRY_CREDENTIAL",
    "VAULT-TOKEN",
  ])("treats %s as a secret", (name) => {
    expect(isSecretVariableName(name)).toBe(true);
  });

  it.each([
    "PATH",
    "HOME",
    "CF_HOME",
    "CF_TRACE",
    "CF_DIAL_TIMEOUT",
    "HTTPS_PROXY",
    "no_proxy",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "LANG",
    "LC_ALL",
    "SystemRoot",
    "TOKENIZERS_PARALLELISM",
    "PASSWORDLESS_LOGIN",
    "SSH_AUTH_SOCK",
    "GIT_ASKPASS",
    "KEYBOARD_LAYOUT",
    "ACCESS_LOG",
  ])("keeps %s, which is no secret by its name", (name) => {
    expect(isSecretVariableName(name)).toBe(false);
  });
});

describe("tunnelProcessEnv", () => {
  const needed = {
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/user",
    CF_HOME: "/home/user",
    CF_TRACE: "false",
    CF_DIAL_TIMEOUT: "30",
    CF_PLUGIN_HOME: "/home/user/.cf-plugins",
    HTTP_PROXY: "http://proxy.example.internal:8080",
    https_proxy: "http://proxy.example.internal:8080",
    NO_PROXY: "localhost,127.0.0.1",
    SSL_CERT_FILE: "/etc/ssl/certs/ca.pem",
    SSL_CERT_DIR: "/etc/ssl/certs",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TZ: "UTC",
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
    ComSpec: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".COM;.EXE;.BAT",
    TEMP: "C:\\Users\\user\\AppData\\Local\\Temp",
    USERPROFILE: "C:\\Users\\user",
    APPDATA: "C:\\Users\\user\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local",
  };

  it("keeps everything cf ssh needs and drops the login and secret-named variables", () => {
    const env = tunnelProcessEnv(
      {
        ...needed,
        SAP_EMAIL: "user@example.com",
        SAP_PASSWORD: "sap-password-value",
        CF_USERNAME: "user@example.com",
        CF_PASSWORD: "cf-password-value",
        GITHUB_TOKEN: "ghp-value",
        NPM_TOKEN: "npm-value",
        OPENAI_API_KEY: "api-key-value",
        UNSET_VARIABLE: undefined,
      },
      undefined,
    );

    expect(env).toEqual(needed);
  });

  it("drops passwords named PWD, access tokens named PAT, key files and the CF container's VCAP data", () => {
    const env = tunnelProcessEnv(
      {
        PATH: "/usr/bin",
        DB_PWD: "x",
        HANA_PWD: "x",
        GITLAB_PAT: "x",
        SSH_KEY: "x",
        SIGNING_KEY: "x",
        ENCRYPTION_KEY: "x",
        SERVICE_KEY: "x",
        MASTER_KEY: "x",
        VCAP_SERVICES: "{}",
        VCAP_APPLICATION: "{}",
        DATABASE_URL: "postgres://app:hunter2@db.internal:5432/app",
        DOCS_URL: "https://example.com/docs",
        HTTPS_PROXY: "http://user:pass@proxy.internal:8080",
      },
      undefined,
    );

    expect(env).toEqual({
      PATH: "/usr/bin",
      DOCS_URL: "https://example.com/docs",
      HTTPS_PROXY: "http://user:pass@proxy.internal:8080",
    });
  });

  it("drops the login variables whatever their case, as Windows names are case-insensitive", () => {
    const env = tunnelProcessEnv({ PATH: "/usr/bin", Sap_Email: "user@example.com", cf_username: "user" }, undefined);

    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("points the forward at the scoped CF_HOME when one is given", () => {
    const env = tunnelProcessEnv(needed, "/tmp/scoped-cf-home");

    expect(env).toEqual({ ...needed, CF_HOME: "/tmp/scoped-cf-home" });
  });

  it("never changes the environment it reads", () => {
    const base = { PATH: "/usr/bin", GITHUB_TOKEN: "ghp-value" };

    tunnelProcessEnv(base, "/tmp/scoped-cf-home");

    expect(base).toEqual({ PATH: "/usr/bin", GITHUB_TOKEN: "ghp-value" });
  });
});
