import type { CredentialCacheKey, DashboardsCredential, OpenSearchClient, ResolvedTarget } from "@saptools/core";
import {
  createOpenSearchClient,
  deleteCachedCredential,
  discoverDashboardsCredential,
  isAuthRejection,
  OpenSearchRequestError,
  printResolvedTarget,
  readCachedCredential,
  resolveTarget,
  writeCachedCredential,
} from "@saptools/core";

import { CLI_NAME, credentialCacheEnabled, readSapCredentials, saptoolsRootFromEnv } from "../config.js";
import { errorMessage } from "../errors.js";

import { cloudLoggingExecutor } from "./cloud-logging-executor.js";
import type { CredentialOpts, TargetOpts } from "./commandTypes.js";
import { printNotice } from "./output.js";

function cacheOptionsFromEnv(): { readonly cliName: string; readonly saptoolsRoot?: string } {
  const root = saptoolsRootFromEnv();
  return { cliName: CLI_NAME, ...(root === undefined ? {} : { saptoolsRoot: root }) };
}

function cacheKeyFor(target: ResolvedTarget, opts: CredentialOpts): CredentialCacheKey {
  return { target, ...(opts.serviceInstance === undefined ? {} : { instanceSelector: opts.serviceInstance }) };
}

function pinsAllow(source: string, opts: CredentialOpts): boolean {
  if (opts.serviceKey.length === 0 && opts.fallbackBindingApp.length === 0) {
    return true;
  }
  const separator = source.indexOf(":");
  const kind = separator === -1 ? source : source.slice(0, separator);
  const label = separator === -1 ? "" : source.slice(separator + 1);
  if (kind === "service-key") {
    return opts.serviceKey.length === 0 || opts.serviceKey.includes(label);
  }
  if (kind === "binding") {
    return opts.fallbackBindingApp.length === 0 || opts.fallbackBindingApp.includes(label);
  }
  return false;
}

function clientFor(credential: DashboardsCredential): OpenSearchClient {
  return createOpenSearchClient({ dashboardsEndpoint: credential.dashboardsEndpoint, username: credential.username, password: credential.password });
}

/**
 * `@saptools/core`'s shared credentials-not-found message names
 * `--allow-mint-credential` as a last resort, worded identically for every
 * consumer of `discoverDashboardsCredential`. This package does not expose
 * that flag (see the Global Constraints note and `shared-options.ts`) — the
 * one line naming it is rewritten here rather than forking the shared
 * message text, so a future wording change upstream stays in sync
 * automatically everywhere except this one substitution.
 */
function withoutMintCredentialMention(message: string): string {
  return message.replace(
    /\s*Pass --allow-mint-credential to temporarily disable SAML and mint a new key as a last resort \(disruptive: breaks SSO dashboards login for all users during the window\)\.?/,
    "",
  );
}

interface CredentialStore {
  readonly read: () => Promise<DashboardsCredential | undefined>;
  readonly save: (credential: DashboardsCredential) => Promise<void>;
  readonly forget: () => Promise<void>;
}

/** The on-disk cache for one target; a failure to save or forget is reported, never fatal. */
function credentialStore(target: ResolvedTarget, opts: CredentialOpts): CredentialStore {
  const enabled = credentialCacheEnabled();
  const cacheOptions = cacheOptionsFromEnv();
  const key = cacheKeyFor(target, opts);
  return {
    read: async () => {
      const cached = enabled && !opts.refreshCredential ? await readCachedCredential(key, cacheOptions) : undefined;
      return cached !== undefined && pinsAllow(cached.source, opts) ? cached : undefined;
    },
    save: async (credential) => {
      if (!enabled) {
        return;
      }
      try {
        await writeCachedCredential(key, credential, cacheOptions);
      } catch (error) {
        printNotice(`could not save the dashboards credential for reuse: ${errorMessage(error)}`);
      }
    },
    forget: async () => {
      if (!enabled) {
        return;
      }
      try {
        await deleteCachedCredential(key, cacheOptions);
      } catch (error) {
        printNotice(`could not forget the rejected dashboards credential: ${errorMessage(error)}`);
      }
    },
  };
}

async function discoverFresh(target: ResolvedTarget, opts: CredentialOpts): Promise<DashboardsCredential> {
  try {
    return await discoverDashboardsCredential(
      target,
      readSapCredentials(),
      {
        ...(opts.serviceInstance === undefined ? {} : { serviceInstance: opts.serviceInstance }),
        ...(opts.serviceKey.length > 0 ? { serviceKeyNames: opts.serviceKey } : {}),
        ...(opts.fallbackBindingApp.length > 0 ? { fallbackBindingApps: opts.fallbackBindingApp } : {}),
        allowMintCredential: false,
        verbose: opts.verbose,
      },
      cloudLoggingExecutor,
    );
  } catch (error) {
    if (error instanceof Error) {
      error.message = withoutMintCredentialMention(error.message);
    }
    throw error;
  }
}

/** The Cloud Foundry router's answer for a route nothing is bound to any more. */
const ROUTE_GONE = /Requested route .* does not exist/i;
const MAX_CAUSE_DEPTH = 5;

function causeCodes(error: unknown): readonly string[] {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    if ("code" in current && typeof current.code === "string") {
      codes.push(current.code);
    }
    current = current.cause;
  }
  return codes;
}

/**
 * A cached entry outlives the instance it was found on: once the instance is
 * deleted or recreated, its host no longer resolves or its route is gone,
 * neither of which is an auth rejection, so nothing would replace the entry
 * until it expires. A 404 from OpenSearch itself (a rolled-over index, an
 * expired Point-in-Time) or a network that is briefly down says nothing about
 * the credential.
 */
function looksLikeVanishedInstance(error: unknown): boolean {
  if (!(error instanceof OpenSearchRequestError)) {
    return false;
  }
  return (error.status === 404 && ROUTE_GONE.test(error.message)) || causeCodes(error).includes("ENOTFOUND");
}

/**
 * The credential is kept for the next command once OpenSearch has accepted
 * it — when the command succeeds or fails for any reason but an auth
 * rejection — and never while it is unproven or refused.
 */
async function runWithFreshCredential<T>(store: CredentialStore, credential: DashboardsCredential, work: (client: OpenSearchClient) => Promise<T>): Promise<T> {
  let rejected = false;
  try {
    return await work(clientFor(credential));
  } catch (error) {
    rejected = isAuthRejection(error);
    throw error;
  } finally {
    if (!rejected) {
      await store.save(credential);
    }
  }
}

/**
 * Every command resolves target -> credential -> client itself; there is no
 * separate login step. A previously discovered credential is reused from the
 * on-disk cache (via `@saptools/core`, scoped by `cliName: "cf-log-search"`)
 * until it expires or OpenSearch rejects it (HTTP 401/403); then the entry is
 * dropped and the command runs once more with a freshly discovered one. A
 * freshly discovered credential that is rejected is not retried — discovery
 * would only find the same one again.
 */
export async function withOpenSearchClient<T>(opts: TargetOpts & CredentialOpts, work: (client: OpenSearchClient) => Promise<T>): Promise<T> {
  const target = await resolveTarget(opts, cloudLoggingExecutor);
  printResolvedTarget(target, CLI_NAME);
  const store = credentialStore(target, opts);

  const cached = await store.read();
  if (cached !== undefined) {
    if (opts.verbose) {
      printNotice(`[verbose] using cached dashboards credential from ${cached.source} on "${cached.instance}" (pass --refresh-credential to rediscover, or \`cf-log-search credential clear\` to forget it)`);
    }
    try {
      return await work(clientFor(cached));
    } catch (error) {
      if (!isAuthRejection(error)) {
        if (looksLikeVanishedInstance(error)) {
          printNotice(`the cached dashboards credential from ${cached.source} may point at an instance that no longer exists; pass --refresh-credential to rediscover it.`);
        }
        throw error;
      }
      printNotice(`cached dashboards credential from ${cached.source} was rejected (${errorMessage(error)}); rediscovering`);
      await store.forget();
    }
  }
  return await runWithFreshCredential(store, await discoverFresh(target, opts), work);
}
