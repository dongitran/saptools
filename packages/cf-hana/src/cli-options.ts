import { CfHanaError } from "./errors.js";

/** A commander parser for an integer option that names the option in its errors. */
export function integerOption(name: string): (value: string) => number {
  return (value) => {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new CfHanaError("CONFIG", `${name} must be an integer; received "${value}"`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw new CfHanaError("CONFIG", `${name} must be a safe integer; received "${value}"`);
    }
    return parsed;
  };
}
