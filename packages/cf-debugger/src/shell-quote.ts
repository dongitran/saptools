// A leading "=" stays quoted because zsh expands `=name` to a command path.
const SHELL_SAFE_WORD = /^[A-Za-z0-9_@%+:,./][A-Za-z0-9_@%+=:,./-]*$/;

/** Single-quotes a value for a POSIX shell command shown to the user. */
export function shellQuoteForCommand(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/** Leaves ordinary names readable and quotes anything a shell could split or expand. */
export function shellWord(value: string): string {
  return SHELL_SAFE_WORD.test(value) ? value : shellQuoteForCommand(value);
}
