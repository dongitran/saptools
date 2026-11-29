import { posix } from "node:path";

import { CfInspectorError } from "./types.js";
import type { BreakpointLocation, RemoteRootSetting } from "./types.js";

const REGEX_PREFIX = "regex:";
// cspell:ignore dgimsuvy
const REGEX_FLAGS_PATTERN = /^[dgimsuvy]*$/;
const TS_JS_EXT_PATTERN = /\.(?:ts|js|mts|mjs|cts|cjs)$/i;

/**
 * `--remote-root regex:...`/`/pattern/flags` lets an operator supply a raw
 * regex on purpose (unlike every other input here, which goes through
 * `escapeRegExp`) — CodeQL correctly flags "regex built from user input" on
 * that path. Bounding length and rejecting the classic nested-quantifier
 * shape (`(x+)+`, `(x*)+`, `(x+)*`, ...) is defense-in-depth: this is a local
 * CLI operated by whoever supplies the pattern, not a network-facing input,
 * so the realistic risk is an operator DoS-ing their own debugger session,
 * but a bad pattern should still fail fast with a clear message rather than
 * hang the process.
 */
const MAX_REMOTE_ROOT_PATTERN_LENGTH = 200;
const NESTED_QUANTIFIER_PATTERN = /\([^()]*[+*][^()]*\)[+*]/;

function assertSafeRemoteRootPattern(pattern: string): void {
  if (pattern.length > MAX_REMOTE_ROOT_PATTERN_LENGTH) {
    throw new CfInspectorError(
      "INVALID_REMOTE_ROOT",
      `--remote-root regex pattern is too long (${pattern.length.toString()} chars, max ${MAX_REMOTE_ROOT_PATTERN_LENGTH.toString()}) — this bounds worst-case backtracking cost`,
    );
  }
  if (NESTED_QUANTIFIER_PATTERN.test(pattern)) {
    throw new CfInspectorError(
      "INVALID_REMOTE_ROOT",
      `--remote-root regex pattern "${pattern}" contains a nested quantifier (e.g. "(x+)+"), which can cause catastrophic backtracking — simplify the pattern`,
    );
  }
}

export function parseBreakpointSpec(input: string): BreakpointLocation {
  const idx = input.lastIndexOf(":");
  if (idx <= 0 || idx === input.length - 1) {
    throw new CfInspectorError(
      "INVALID_BREAKPOINT",
      `Breakpoint must be in 'file:line' form, received: "${input}"`,
    );
  }
  const file = input.slice(0, idx).trim();
  const lineRaw = input.slice(idx + 1).trim();
  const line = Number.parseInt(lineRaw, 10);
  if (!Number.isInteger(line) || line <= 0 || line.toString() !== lineRaw) {
    throw new CfInspectorError(
      "INVALID_BREAKPOINT",
      `Breakpoint line must be a positive integer, received: "${lineRaw}"`,
    );
  }
  if (file.length === 0) {
    throw new CfInspectorError(
      "INVALID_BREAKPOINT",
      `Breakpoint file path is empty in "${input}"`,
    );
  }
  if (/:\d+$/u.test(file)) {
    throw new CfInspectorError(
      "INVALID_BREAKPOINT",
      `Breakpoint must be in 'file:line' form; a column, as in "${input}", is not supported`,
    );
  }
  return { file, line };
}

export function parseRemoteRoot(value: string | undefined): RemoteRootSetting {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return { kind: "none" };
  }
  if (trimmed.startsWith(REGEX_PREFIX)) {
    return toRegex(trimmed.slice(REGEX_PREFIX.length), "");
  }
  const slashRegex = parseSlashDelimited(trimmed);
  if (slashRegex !== undefined) {
    return toRegex(slashRegex.pattern, slashRegex.flags);
  }
  return { kind: "literal", value: stripTrailingSlash(literalRootPath(trimmed)) };
}

const FILE_URL_PREFIX = /^file:\/\//i;

/**
 * A literal root as the path in a script's file URL: `file:///home/vcap/app`
 * names the same root as `/home/vcap/app`, and that path starts at `/`. A file
 * URL is decoded, `%20` to a space: Node encodes such characters in the URL of
 * an ES module and keeps some of them in that of a CommonJS module, and the
 * path matches both. A plain path is taken as written.
 */
function literalRootPath(value: string): string {
  const path = FILE_URL_PREFIX.test(value) ? decodedUrlPath(value.replace(FILE_URL_PREFIX, "")) : value;
  return path.startsWith("/") ? path : `/${path}`;
}

function decodedUrlPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // A malformed escape decodes to nothing; keep the path as written.
    return path;
  }
}

/**
 * Compiles a breakpoint URL pattern the way V8 compiles a `urlRegex`: without
 * flags. This is the one place a pattern from `--remote-root` becomes a
 * RegExp in this process. Its raw-regex mode is an intentional, documented
 * escape hatch: every other input goes through `escapeRegExp`, and
 * `assertSafeRemoteRootPattern` rejects patterns over 200 chars and the
 * classic nested-quantifier ReDoS shape first. Escaping it, the only sanitizer
 * CodeQL's js/regex-injection query recognizes, would defeat the feature.
 */
export function compileUrlRegex(source: string): RegExp {
  // codeql[js/regex-injection]
  return new RegExp(source);
}

function toRegex(pattern: string, flags: string): RemoteRootSetting {
  assertSafeRemoteRootPattern(pattern);
  try {
    compileUrlRegex(pattern);
  } catch (error: unknown) {
    throw new CfInspectorError(
      "INVALID_REMOTE_ROOT",
      `--remote-root regex does not compile: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { kind: "regex", pattern, flags };
}

/**
 * True when `pattern` holds a "/" that is neither escaped nor inside a
 * character class. Such a slash would end a JavaScript regex literal, so a
 * value containing one is a path, not `/pattern/flags`.
 */
function hasBareSlash(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
    } else if (char === "[") {
      inClass = true;
    } else if (char === "]") {
      inClass = false;
    } else if (char === "/" && !inClass) {
      return true;
    }
  }
  return false;
}

function parseSlashDelimited(value: string): { pattern: string; flags: string } | undefined {
  if (!value.startsWith("/")) {
    return undefined;
  }
  const closing = findLastUnescapedSlash(value);
  if (closing <= 0) {
    return undefined;
  }
  const flags = value.slice(closing + 1);
  const pattern = value.slice(1, closing);
  // Disambiguate with literal paths. A path such as "/home/vcap/app/" or
  // "/home/vcap/app/node_modules/ms" parses as `/<pattern>/<flags>`, but its
  // pattern part holds bare slashes, which no regex literal can. A path of two
  // segments, such as "/opt/ms", has no bare slash either, but uses no regex
  // syntax: the flags are ignored anyway, so such a value can only mean that
  // directory. Without flags, a one-segment path with a trailing slash, such
  // as "/c++/" or "/app(1)/", may use regex characters too, so only an anchor
  // or an escape, as in "/^\/srv\/app$/", makes it a regex.
  const syntax = flags.length === 0 ? UNMISTAKABLE_REGEX_SYNTAX : REGEX_SYNTAX;
  if (
    !REGEX_FLAGS_PATTERN.test(flags) ||
    hasBareSlash(pattern) ||
    !syntax.test(pattern)
  ) {
    return undefined;
  }
  return { pattern, flags };
}

/** Characters that only a regex needs; `.` and `-` are common in directory names. */
const REGEX_SYNTAX = /[\\^$*+?()[\]{}|]/u;

/** What no directory name holds: a leading `^`, a trailing `$`, or an escape. */
const UNMISTAKABLE_REGEX_SYNTAX = /^\^|\$$|\\/u;

function findLastUnescapedSlash(value: string): number {
  for (let i = value.length - 1; i > 0; i--) {
    if (value[i] === "/" && !isEscaped(value, i)) {
      return i;
    }
  }
  return -1;
}

function isEscaped(value: string, idx: number): boolean {
  let backslashes = 0;
  for (let i = idx - 1; i >= 0; i--) {
    if (value[i] === "\\") {
      backslashes++;
    } else {
      break;
    }
  }
  return backslashes % 2 === 1;
}

function stripTrailingSlash(value: string): string {
  if (value.length > 1 && value.endsWith("/")) {
    return value.slice(0, -1);
  }
  return value;
}

/**
 * Readies a regex root to sit between `file://` and the file: its anchors,
 * which would stand mid-pattern there, are dropped, and each top-level
 * alternative loses a trailing slash, written `/` or `\/`, since the separator
 * follows anyway; a lone `/`, the root directory, is left empty.
 */
function normalizeRegexRootPattern(pattern: string): string {
  return splitAlternatives(dropEdgeAnchors(pattern)).map(stripTrailingRegexSlash).join("|");
}

/**
 * Drops `^` at the start of the pattern, an alternative, or a group, and `$`
 * at the end of one: `^/(srv$|opt$)` becomes `/(srv|opt)`. An escaped anchor
 * and one in a character class are characters of the path, and stay.
 */
function dropEdgeAnchors(pattern: string): string {
  let result = "";
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern.charAt(i);
    if (char === "\\") {
      result += pattern.slice(i, i + 2);
      i++;
    } else if (inClass) {
      inClass = char !== "]";
      result += char;
    } else if (char === "^" && (result === "" || /(?:\((?:\?:)?|\|)$/u.test(result))) {
      continue;
    } else if (char === "$" && (i === pattern.length - 1 || pattern[i + 1] === ")" || pattern[i + 1] === "|")) {
      continue;
    } else {
      inClass = char === "[";
      result += char;
    }
  }
  return result;
}

/** The top-level alternatives of a regex: split at each `|` outside groups and classes. */
function splitAlternatives(pattern: string): readonly string[] {
  const alternatives: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
    } else if (inClass) {
      inClass = char !== "]";
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      depth++;
    } else if (char === ")") {
      depth--;
    } else if (char === "|" && depth === 0) {
      alternatives.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  alternatives.push(pattern.slice(start));
  return alternatives;
}

/** Drops a trailing slash of a regex, written `/` or `\/`; stripping only the `/` of `\/` would leave a lone `\`. */
function stripTrailingRegexSlash(value: string): string {
  if (!value.endsWith("/")) {
    return value;
  }
  return isEscaped(value, value.length - 1) ? value.slice(0, -2) : value.slice(0, -1);
}

function buildFileUrlRegex(embeddedRoot: string, tail: string, separator: "" | "/"): string {
  return `^file://${embeddedRoot}${separator}${tail}$`;
}

function rootSeparator(rawPattern: string): "" | "/" {
  return rawPattern.endsWith("/") ? "" : "/";
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * Characters Node percent-encodes in the file URL of a script, besides
 * controls and non-ASCII ones: `[`, `]`, `^`, `|`, and `~` in that of an ES
 * module, and `^` in that of a CommonJS module on Node 24.
 */
const URL_ENCODED_CHARS: ReadonlySet<string> = new Set([
  " ", "\"", "#", "%", "<", ">", "?", "`", "{", "}", "\\", "[", "]", "^", "|", "~",
]);

/**
 * A pattern for a path as it appears in a script URL. Node percent-encodes
 * spaces, non-ASCII letters, `#`, `%`, and a few other characters in the file
 * URL of a script, while a script compiled from a plain path keeps them, so
 * such a character matches either way.
 */
function urlPathPattern(path: string): string {
  let pattern = "";
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    const escaped = escapeRegExp(char);
    const encoded = code < 0x20 || code > 0x7e || URL_ENCODED_CHARS.has(char) ? percentEncoded(char) : undefined;
    pattern += encoded === undefined ? escaped : `(?:${escaped}|${encoded})`;
  }
  return pattern;
}

function percentEncoded(char: string): string | undefined {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x80) {
    // encodeURIComponent keeps some of these, such as `~`.
    return `%${code.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  try {
    return encodeURIComponent(char);
  } catch {
    // A lone surrogate has no UTF-8 form, so no URL holds it encoded.
    return undefined;
  }
}

/**
 * The path as the script URL would hold it: doubled slashes and `.` and `..`
 * segments resolved, then a leading "./", "../", or slash dropped, so the
 * path matches as a suffix of the URL. A dot that starts a name, as in
 * ".next/server", is kept.
 */
function normalizeRelative(file: string): string {
  return posix.normalize(file.replaceAll("\\", "/")).replace(/^(?:\.{1,2}\/|\/)+/, "");
}

/**
 * Drops the extension and says which extensions the file stands for: the
 * TypeScript ones for a `.ts`, `.mts`, or `.cts` file, the JavaScript ones for
 * the others. A `.ts` file never stands for the `.js` compiled from it: V8 lists
 * the compiled `.js` alone, with other line numbers, and reports a `.ts` URL
 * only for TypeScript that Node runs itself, with the lines of the source
 * under type stripping, though a transform or loader can shift them.
 */
function dropExtension(file: string): { stem: string; extensions: string } {
  const match = TS_JS_EXT_PATTERN.exec(file);
  if (!match) {
    return { stem: file, extensions: OPTIONAL_EXT_GROUP };
  }
  const typeScript = /^\.[mc]?ts$/i.test(match[0]);
  return { stem: file.slice(0, match.index), extensions: typeScript ? TS_EXT_GROUP : JS_EXT_GROUP };
}

const TS_EXT_GROUP = String.raw`\.(?:ts|mts|cts)`;
const JS_EXT_GROUP = String.raw`\.(?:js|mjs|cjs)`;
const OPTIONAL_EXT_GROUP = String.raw`(?:\.(?:ts|js|mts|mjs|cts|cjs))?`;

export interface BuildUrlRegexInput {
  readonly file: string;
  readonly remoteRoot: RemoteRootSetting;
}

export function buildBreakpointUrlRegex(input: BuildUrlRegexInput): string {
  const normalized = normalizeRelative(input.file);
  const { stem, extensions } = dropExtension(normalized);
  const tail = `${urlPathPattern(stem)}${extensions}`;

  switch (input.remoteRoot.kind) {
    case "none": {
      return `(?:^|/)${tail}$`;
    }
    case "literal": {
      const root = input.remoteRoot.value;
      return buildFileUrlRegex(urlPathPattern(root), tail, rootSeparator(root));
    }
    case "regex": {
      const root = normalizeRegexRootPattern(input.remoteRoot.pattern);
      // Wrap the user pattern in a non-capturing group so alternation in the
      // user's regex (e.g. `regex:a|b`) does not bind to the surrounding
      // `^file://` / tail. Without this, the engine would parse the result as
      // `(^file://a)|(b/.../src/...$)`.
      return buildFileUrlRegex(`(?:${root})`, tail, "/");
    }
  }
}

/**
 * Drops each location that names the same breakpoint as an earlier one. V8
 * refuses a second breakpoint on the same URL pattern and line, so `./a.js:8`
 * after `a.js:8` would fail the whole command.
 */
export function uniqueBreakpointLocations(
  locations: readonly BreakpointLocation[],
  remoteRoot: RemoteRootSetting,
): readonly BreakpointLocation[] {
  const seen = new Set<string>();
  return locations.filter((location) => {
    const key = `${location.line.toString()} ${buildBreakpointUrlRegex({ file: location.file, remoteRoot })}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}
