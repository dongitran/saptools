// cspell:words APIKEY APIKEYS PASSWD PASSWORDLESS
/** The forward runs on the CF session alone, so it never carries a login. */
const LOGIN_VARIABLES: ReadonlySet<string> = new Set([
  "SAP_EMAIL",
  "SAP_PASSWORD",
  "CF_USERNAME",
  "CF_PASSWORD",
]);

const SECRET_SEGMENTS: ReadonlySet<string> = new Set([
  "TOKEN",
  "TOKENS",
  "SECRET",
  "SECRETS",
  "PASSWORD",
  "PASSWORDS",
  "PASSWD",
  "PASS",
  "PASSPHRASE",
  "CREDENTIAL",
  "CREDENTIALS",
  "APIKEY",
  "APIKEYS",
]);

/** Segments that name a secret only when a `KEY` segment follows them. */
const KEY_QUALIFIERS: ReadonlySet<string> = new Set(["API", "PRIVATE", "ACCESS"]);
const KEY_SEGMENTS: ReadonlySet<string> = new Set(["KEY", "KEYS"]);

/** `GITHUB_TOKEN`, `vault-token` and `npmAuthToken` all have a `TOKEN` segment. */
function nameSegments(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((segment) => segment.length > 0);
}

/**
 * Whether a variable's name marks it as a secret, judged by whole name
 * segments, so `TOKENIZERS_PARALLELISM` or `PASSWORDLESS_LOGIN` are not.
 */
export function isSecretVariableName(name: string): boolean {
  const segments = nameSegments(name);
  return segments.some(
    (segment, index) =>
      SECRET_SEGMENTS.has(segment) ||
      (KEY_QUALIFIERS.has(segment) && KEY_SEGMENTS.has(segments[index + 1] ?? "")),
  );
}

function isWithheld(name: string): boolean {
  return LOGIN_VARIABLES.has(name.toUpperCase()) || isSecretVariableName(name);
}

/**
 * The environment of a detached `cf ssh` forward. It outlives this run by up
 * to the keepalive, so it gets the caller's environment without the logins
 * and without any variable named as a secret (`GITHUB_TOKEN`, `NPM_TOKEN`,
 * `OPENAI_API_KEY`, ...). What `cf ssh` reads stays: `PATH`, `HOME`, the
 * `CF_*` settings, proxies, TLS CA settings, locale, and the Windows system
 * variables; none of those is named as a secret.
 */
export function tunnelProcessEnv(base: NodeJS.ProcessEnv, cfHome: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !isWithheld(name)) {
      env[name] = value;
    }
  }
  if (cfHome !== undefined) {
    env["CF_HOME"] = cfHome;
  }
  return env;
}
