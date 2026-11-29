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
  return { kind: "literal", value: stripTrailingSlash(trimmed) };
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

function normalizeRegexRootPattern(pattern: string): string {
  const withoutStartAnchor = pattern.startsWith("^") ? pattern.slice(1) : pattern;
  const withoutEndAnchor =
    withoutStartAnchor.endsWith("$") && !isEscaped(withoutStartAnchor, withoutStartAnchor.length - 1)
      ? withoutStartAnchor.slice(0, -1)
      : withoutStartAnchor;
  return stripTrailingSlash(withoutEndAnchor);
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
 * Drops a leading "./", "../", or slash, so the path matches as a suffix of
 * the script URL. A dot that starts a name, as in ".next/server", is kept.
 */
function normalizeRelative(file: string): string {
  return file.replaceAll("\\", "/").replace(/^(?:\.{1,2}\/|\/)+/, "");
}

function dropExtension(file: string): { stem: string; matchedExt: boolean } {
  const match = TS_JS_EXT_PATTERN.exec(file);
  if (!match) {
    return { stem: file, matchedExt: false };
  }
  return { stem: file.slice(0, match.index), matchedExt: true };
}

const EXT_GROUP = String.raw`\.(?:ts|js|mts|mjs|cts|cjs)`;
const OPTIONAL_EXT_GROUP = String.raw`(?:\.(?:ts|js|mts|mjs|cts|cjs))?`;

export interface BuildUrlRegexInput {
  readonly file: string;
  readonly remoteRoot: RemoteRootSetting;
}

export function buildBreakpointUrlRegex(input: BuildUrlRegexInput): string {
  const normalized = normalizeRelative(input.file);
  const { stem, matchedExt } = dropExtension(normalized);
  const escapedStem = escapeRegExp(stem);
  const tail = matchedExt ? `${escapedStem}${EXT_GROUP}` : `${escapedStem}${OPTIONAL_EXT_GROUP}`;

  switch (input.remoteRoot.kind) {
    case "none": {
      return `(?:^|/)${tail}$`;
    }
    case "literal": {
      const root = input.remoteRoot.value;
      return buildFileUrlRegex(escapeRegExp(root), tail, rootSeparator(root));
    }
    case "regex": {
      const root = normalizeRegexRootPattern(input.remoteRoot.pattern);
      // Wrap the user pattern in a non-capturing group so alternation in the
      // user's regex (e.g. `regex:a|b`) does not bind to the surrounding
      // `^file://` / tail. Without this, the engine would parse the result as
      // `(^file://a)|(b/.../src/...$)`.
      return buildFileUrlRegex(`(?:${root})`, tail, rootSeparator(root));
    }
  }
}
