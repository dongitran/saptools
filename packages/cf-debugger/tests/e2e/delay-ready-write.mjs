// A plain Node.js preload for E2E tests, loaded with `node --import`. It holds the rename that publishes the "ready" session state for a moment, so a test can deliver a
// signal while that write is in flight. The marker file tells the test the write is being held.
import { readFileSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

const marker = process.env["CF_DEBUGGER_TEST_READY_WRITE_MARKER"];
const originalRename = fsPromises.rename;
let held = false;

fsPromises.rename = async (from, to) => {
  if (
    !held
    && marker !== undefined
    && String(to).endsWith("cf-debugger-state-v2.json")
    && /"status":\s*"ready"/.test(readFileSync(from, "utf8"))
  ) {
    held = true;
    writeFileSync(marker, "held\n");
    await delay(1_500);
  }
  await originalRename(from, to);
};
// The CLI bundle imports `rename` by name; refresh the builtin ESM bindings to the patched function.
syncBuiltinESMExports();
