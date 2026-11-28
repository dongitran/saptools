// cspell:words APIKEY APIKEYS PASSWD PASSWORDLESS
/**
 * The forward runs on the CF session alone, so it never carries a login, nor,
 * inside a CF container, the app's VCAP data with every binding's credentials.
 */
const LOGIN_VARIABLES: ReadonlySet<string> = new Set([
  "SAP_EMAIL",
  "SAP_PASSWORD",
  "CF_USERNAME",
  "CF_PASSWORD",
  "VCAP_SERVICES",
  "VCAP_APPLICATION",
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
  "PWD",
  "PAT",
  "CREDENTIAL",
  "CREDENTIALS",
  "APIKEY",
  "APIKEYS",
]);

/** Segments that name a secret only when a `KEY` segment follows them. */
const KEY_QUALIFIERS: ReadonlySet<string> = new Set([
  "API",
  "PRIVATE",
  "ACCESS",
  "SSH",
  "SIGNING",
  "ENCRYPTION",
  "SERVICE",
  "MASTER",
]);

/** Proxies may carry a login the forward needs to get out; any other URL with one is withheld. */
const PROXY_VARIABLES: ReadonlySet<string> = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);
const URL_WITH_LOGIN = /:\/\/[^/@\s:]+:[^/@\s]*@/;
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

function isWithheld(name: string, value: string): boolean {
  const upper = name.toUpperCase();
  return (
    LOGIN_VARIABLES.has(upper) ||
    isSecretVariableName(name) ||
    (!PROXY_VARIABLES.has(upper) && URL_WITH_LOGIN.test(value))
  );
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
    if (value !== undefined && !isWithheld(name, value)) {
      env[name] = value;
    }
  }
  if (cfHome !== undefined) {
    env["CF_HOME"] = cfHome;
  }
  return env;
}
