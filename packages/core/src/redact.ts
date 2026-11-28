const AUTH_SCHEME_VALUE = /\b(Basic|Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi;
/**
 * A scheme of at most 32 characters, then userinfo up to the last `@` before
 * the host — a password may itself hold an `@`. The bounded scheme keeps the
 * scan linear on long dotted text.
 */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]*@/gi;
/** A JSON string's contents, backslash escapes included, so an escaped quote cannot end the match early. */
const JSON_STRING_CONTENTS = String.raw`(?:[^"\\]|\\.)*`;
/** Keys are short; bounding them keeps an unterminated key from making the scan quadratic. */
const SECRET_JSON_KEY = String.raw`[^"\\]{0,64}?(?:password|passwd|secret|token|authorization|credential|api_?key|api-key)[^"\\]{0,64}`;
const JSON_SECRET_VALUE = new RegExp(String.raw`"(${SECRET_JSON_KEY})"\s*:\s*"${JSON_STRING_CONTENTS}"`, "gi");
const PARAMETER_SECRET_VALUE = /\b((?:password|passwd|secret|client_?secret|token|access_token|refresh_token|id_token|api_?key|_?auth_?token)=)[^&\s"']+/gi;

/**
 * Best-effort removal of the credential shapes an HTTP error body, a URL or a
 * tool's stderr can carry — an `Authorization` value, URL userinfo, a secret
 * JSON field, a secret query parameter — before the text reaches a terminal,
 * a log or a saved state file. Every pattern runs in linear time, so long
 * input cannot stall it.
 */
export function redactCredentials(text: string): string {
  return text
    .replace(AUTH_SCHEME_VALUE, "$1 [redacted]")
    .replace(URL_USERINFO, "$1[redacted]@")
    .replace(JSON_SECRET_VALUE, (_match, key: string) => `"${key}":"[redacted]"`)
    .replace(PARAMETER_SECRET_VALUE, "$1[redacted]");
}
