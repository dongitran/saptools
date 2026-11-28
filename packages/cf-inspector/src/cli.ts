import process from "node:process";

import { formatCliError } from "./cli/errors.js";
import { main } from "./cli/program.js";

try {
  await main(process.argv);
} catch (err: unknown) {
  process.stderr.write(formatCliError(err));
  process.exit(1);
}
