import process from "node:process";

import { fetchInspectorVersion } from "../../inspector/discovery.js";
import type { AttachCommandOptions } from "../commandTypes.js";
import { writeJson } from "../output.js";
import { withTerminationSignal } from "../signals.js";
import { openTarget, resolveTargetWithCurrentCfTarget } from "../target.js";

export async function handleAttach(opts: AttachCommandOptions): Promise<void> {
  const target = await resolveTargetWithCurrentCfTarget(opts);
  await withTerminationSignal(async (signal) => {
    const tunnel = await openTarget(target, undefined, signal);
    try {
      const version = await fetchInspectorVersion(tunnel.host, tunnel.port, 5_000, signal);
      if (opts.json) {
        writeJson({ host: tunnel.host, port: tunnel.port, ...version });
        return;
      }
      process.stdout.write(
        `Connected to ${tunnel.host}:${tunnel.port.toString()}\n` +
          `  Browser: ${version.browser}\n` +
          `  Protocol: ${version.protocolVersion}\n`,
      );
    } finally {
      await tunnel.dispose();
    }
  });
}
