import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

import { Command } from "commander";
import { vi } from "vitest";

import type { JiraTokens } from "../../../src/types.js";

export const TEST_API_ROOT = "https://jira-api.example.test/ex/jira";
export const TEST_CLOUD_ID = "cloud-cli";
export const TEST_REST_ROOT = `${TEST_API_ROOT}/${TEST_CLOUD_ID}/rest/api/3`;
export const TEST_AUTHORIZATION = "Bearer cli-access-token";

/**
 * Global flags every command test passes. `--auth oauth` makes the CLI skip the Atlassian API token
 * lookup entirely, so a token exported in the developer's shell can never be read.
 */
export const OAUTH_ARGS = ["--auth", "oauth", "--api-root", TEST_API_ROOT] as const;

const CREDENTIAL_ENV_VARS = [
  "JIRA_API_TOKEN",
  "ATLASSIAN_API_TOKEN",
  "JIRA_EMAIL",
  "ATLASSIAN_EMAIL",
  "JIRA_SITE_URL",
  "JIRA_BASE_URL",
  "JIRA_CLOUD_ID",
  "SAPTOOLS_JIRA_API_ROOT",
  "JIRA_CLIENT_ID",
  "JIRA_CLIENT_SECRET",
] as const;

type FetchInput = Parameters<typeof fetch>[0];

export interface RecordedRequest {
  readonly body: RequestInit["body"];
  readonly headers: Headers;
  readonly method: string;
  readonly url: string;
}

export type FakeJiraResponder = (request: RecordedRequest) => Response | Promise<Response>;

export interface CliRunResult {
  readonly stderr: string;
  readonly stdout: string;
}

export interface CliHarness {
  readonly cleanup: () => Promise<void>;
  readonly home: string;
  /** Registers the response for one exact `METHOD url`; any other request fails loudly. */
  readonly on: (method: string, url: string, respond: FakeJiraResponder) => void;
  readonly requests: () => readonly RecordedRequest[];
  readonly run: (register: (program: Command) => void, args: readonly string[]) => Promise<CliRunResult>;
}

/** The global options `src/cli.ts` declares, which every command reads through `program.opts()`. */
export function createGlobalOptionsProgram(): Command {
  return new Command()
    .name("jira")
    .exitOverride()
    .option("--auth <mode>", "Credential selection: auto, api-token, or oauth", "auto")
    .option("--site-url <url>", "Atlassian site URL for API token auth")
    .option("--cloud-id <id>", "Atlassian cloud ID for a scoped API token")
    .option("--api-root <url>", "Jira API root for Atlassian Cloud or tests")
    .option("--token-store <path>", "Path to the shared jira-oauth-client token store")
    .option("--client-id <id>", "Atlassian OAuth app client ID")
    .option("--client-secret <secret>", "Atlassian OAuth app client secret")
    .option("--port <number>", "OAuth callback port")
    .option("--no-hints", "Suppress local custom field hint footers");
}

/**
 * Isolates one CLI test: a temp HOME holding a usable OAuth token store, no API token variables,
 * and a recording `fetch` stub, so nothing reaches Atlassian or the real `~/.saptools`.
 */
export async function createCliHarness(): Promise<CliHarness> {
  const home = await mkdtemp(join(tmpdir(), "saptools-jira-cli-unit-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  for (const name of CREDENTIAL_ENV_VARS) {
    vi.stubEnv(name, undefined);
  }
  const cleanup = async (): Promise<void> => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { force: true, recursive: true });
  };
  if (homedir() !== home) {
    await cleanup();
    throw new Error("HOME could not be redirected to a temp folder; refusing to run CLI tests.");
  }

  await writeTokenStore(home);
  const routes = new Map<string, FakeJiraResponder>();
  const recorded: RecordedRequest[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: FetchInput, init?: RequestInit): Promise<Response> => {
    const request: RecordedRequest = {
      body: init?.body,
      headers: new Headers(init?.headers),
      method: init?.method ?? "GET",
      url: requestUrl(input),
    };
    recorded.push(request);
    const respond = routes.get(`${request.method} ${request.url}`);
    if (respond === undefined) {
      throw new Error(`Unexpected Jira request: ${request.method} ${request.url}`);
    }
    return await respond(request);
  }));

  return {
    cleanup,
    home,
    on: (method, url, respond) => {
      routes.set(`${method} ${url}`, respond);
    },
    requests: () => [...recorded],
    // Name the temp store explicitly: jira-oauth-client resolves its default store from the real HOME
    // when it is first imported, before HOME is redirected, so a token refresh would otherwise write there.
    run: async (register, args) => await runCli(register, ["--token-store", tokenStorePath(home), ...args]),
  };
}

function tokenStorePath(home: string): string {
  return join(home, ".jira-oauth", "tokens.json");
}

export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status,
  });
}

export function jsonBody(request: RecordedRequest | undefined): unknown {
  if (typeof request?.body !== "string") {
    throw new TypeError("Expected a JSON request body.");
  }
  const parsed: unknown = JSON.parse(request.body);
  return parsed;
}

export function requestSummary(requests: readonly RecordedRequest[]): string[] {
  return requests.map((request) => `${request.method} ${request.url}`);
}

export function uploadedFileNames(request: RecordedRequest | undefined): string[] {
  const body = request?.body;
  if (!(body instanceof FormData)) {
    throw new TypeError("Expected a multipart upload body.");
  }
  return body.getAll("file").map((part) => (part instanceof File ? part.name : "(not a file)"));
}

async function runCli(
  register: (program: Command) => void,
  args: readonly string[],
): Promise<CliRunResult> {
  const program = createGlobalOptionsProgram();
  register(program);
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await program.parseAsync(["node", "jira", ...args]);
    return {
      stderr: stderr.mock.calls.map((call) => String(call[0])).join(""),
      stdout: stdout.mock.calls.map((call) => String(call[0])).join(""),
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

async function writeTokenStore(home: string): Promise<void> {
  const tokens: JiraTokens = {
    accessToken: "cli-access-token",
    cloudId: TEST_CLOUD_ID,
    cloudName: "CLI Test Jira",
    expiresIn: 3600,
    issuedAt: Date.now(),
    refreshToken: "cli-refresh-token",
    scope: "read:jira-work write:jira-work offline_access",
    tokenType: "Bearer",
  };
  const path = tokenStorePath(home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(tokens)}\n`, { mode: 0o600 });
}

function requestUrl(input: FetchInput): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}
