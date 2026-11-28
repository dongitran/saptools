import { existsSync, watch } from "node:fs";
import { access, chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import {
  readState,
  runCliCommand,
  CF_DEBUGGER_STATE_FILENAME,
  SAPTOOLS_DIR_NAME,
  spawnCli,
  startCli,
  stopCli,
  type StartedSession,
  waitForCliExit,
} from "./cli-helpers.js";
import {
  CLI_PATH,
  buildEnv,
  canConnect,
  cleanupHome,
  createIsolatedHome,
  findFreeLocalPort,
} from "./helpers.js";

const FAKE_CF_PATH = join(dirname(fileURLToPath(import.meta.url)), "fake-cf.mjs");
const READY_WRITE_DELAY_PATH = join(dirname(fileURLToPath(import.meta.url)), "delay-ready-write.mjs");

interface DebuggerStateForTest {
  readonly version: "2";
  readonly sessions: readonly {
    readonly sessionId: string;
    readonly pid: number;
    readonly controllerPid: number;
    readonly tunnelPid?: number;
    readonly app: string;
    readonly process: string;
    readonly instance: number;
    readonly status: string;
    readonly localPort: number;
    readonly hostname: string;
    readonly region: string;
    readonly org: string;
    readonly space: string;
    readonly apiEndpoint: string;
    readonly remotePort: number;
    readonly remoteNodePid?: number;
    readonly cfHomeDir: string;
    readonly startedAt: string;
  }[];
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  if (existsSync(path)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(dirname(path));
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`Timed out waiting for ${path}`));
    }, timeoutMs);
    watcher.on("change", () => {
      if (!existsSync(path)) {
        return;
      }
      clearTimeout(timer);
      watcher.close();
      resolve();
    });
    watcher.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function waitForCliExitWithin(
  child: StartedSession["child"],
  timeoutMs: number,
): Promise<{ readonly code: number | null }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      waitForCliExit(child),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error("CLI did not exit after stop request")); }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function targetArgs(app = "demo-app"): readonly string[] {
  return [
    "--region",
    "eu10",
    "--org",
    "org-a",
    "--space",
    "dev",
    "--app",
    app,
  ];
}

const TARGET_ARGS = targetArgs();

function createFakeEnv(homeDir: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...buildEnv(homeDir),
    SAP_EMAIL: "user@example.com",
    SAP_PASSWORD: "opaque-value",
    CF_DEBUGGER_CF_BIN: FAKE_CF_PATH,
    CF_DEBUGGER_FAKE_LOG: join(homeDir, "fake-cf.log"),
    ...overrides,
  };
}

async function readFakeCommands(homeDir: string): Promise<readonly string[]> {
  const raw = await readFile(join(homeDir, "fake-cf.log"), "utf8").catch(() => "");
  return raw
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const entry = JSON.parse(line) as { args: readonly string[] };
      return entry.args.join(" ");
    });
}

async function writeState(homeDir: string, state: DebuggerStateForTest): Promise<void> {
  await mkdir(join(homeDir, SAPTOOLS_DIR_NAME), { recursive: true });
  await writeFile(
    join(homeDir, SAPTOOLS_DIR_NAME, CF_DEBUGGER_STATE_FILENAME),
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8",
  );
}

test("CLI reports the package version", async () => {
  const homeDir = await createIsolatedHome();
  try {
    const result = await runCliCommand(createFakeEnv(homeDir), ["--version"]);
    expect(result.code, result.stderr).toBe(0);
    // The CLI reads its version from package.json at runtime, so the test must too, or every release bump breaks it.
    const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { readonly version: string };
    expect(result.stdout.trim()).toBe(manifest.version);
  } finally {
    await cleanupHome(homeDir);
  }
});

test("CLI rejects unsafe API endpoint overrides before invoking cf", async () => {
  const invalidEndpoints = [
    "http://plaintext.example",
    "ftp://x",
    "--skip-ssl-validation",
    "   ",
    "https://u:p@h.example",
    "https://h.example/?q=1",
    "https://h.example/#fragment",
    "https://h.example/path",
    "https://h.example/\n",
    "not-a-url",
  ];
  for (const endpoint of invalidEndpoints) {
    const homeDir = await createIsolatedHome();
    try {
      const result = await runCliCommand(createFakeEnv(homeDir), [
        "start",
        "--org",
        "org-a",
        "--space",
        "dev",
        "--app",
        "demo-app",
        "--api-endpoint",
        endpoint,
      ]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("Error [UNSAFE_INPUT]");
      await expect(readFakeCommands(homeDir)).resolves.toEqual([]);
    } finally {
      await cleanupHome(homeDir);
    }
  }
});

test("CLI accepts a private HTTPS API endpoint and invokes cf api once", async () => {
  const homeDir = await createIsolatedHome();
  try {
    const result = await runCliCommand(createFakeEnv(homeDir, {
      CF_DEBUGGER_FAKE_AUTH_FAIL: "1",
    }), [
      "start",
      ...TARGET_ARGS,
      "--api-endpoint",
      "https://api.cf.internal.example",
    ]);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("CF_AUTH_FAILED");
    const commands = await readFakeCommands(homeDir);
    expect(commands.filter((command) =>
      command === "api https://api.cf.internal.example"
    )).toHaveLength(1);
    expect(commands.filter((command) => command === "auth")).toHaveLength(1);
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User can start, inspect, and stop a fake-backed session", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, ["start", ...TARGET_ARGS, "--verbose"], 10_000);
    await expect(canConnect(session.localPort, 1_000)).resolves.toBe(true);
    const startupCommands = await readFakeCommands(homeDir);
    expect(startupCommands).toContain("app demo-app --guid");
    expect(startupCommands).not.toContain("app demo-app");

    const list = await runCliCommand(env, ["list"]);
    expect(list.code, list.stderr).toBe(0);
    const listed = JSON.parse(list.stdout) as readonly { app: string; status: string }[];
    expect(listed).toContainEqual(expect.objectContaining({ app: "demo-app", status: "ready" }));

    const status = await runCliCommand(env, ["status", ...TARGET_ARGS]);
    expect(status.code, status.stderr).toBe(0);
    const statusJson = JSON.parse(status.stdout) as { app?: string; status?: string } | null;
    expect(statusJson).toMatchObject({ app: "demo-app", status: "ready" });

    const stop = await runCliCommand(env, ["stop", ...TARGET_ARGS]);
    expect(stop.code, stop.stderr).toBe(0);
    const ownerExit = await waitForCliExit(session.child);
    expect(ownerExit.code).toBe(0);

    const state = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(state?.sessions ?? []).toEqual([]);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("User can disambiguate status and stop with exact API endpoint or Node PID", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  const startedAt = new Date().toISOString();
  const commonSession = {
    pid: process.pid,
    controllerPid: process.pid,
    hostname: hostname(),
    region: "eu10",
    org: "org-a",
    space: "dev",
    app: "demo-app",
    process: "web",
    instance: 0,
    remotePort: 9229,
    startedAt,
    status: "starting",
  } as const;

  try {
    await writeState(homeDir, {
      version: "2",
      sessions: [
        {
          ...commonSession,
          sessionId: "selector-a",
          apiEndpoint: "https://api-a.example.invalid",
          localPort: 29_980,
          cfHomeDir: join(homeDir, "selector-a-home"),
        },
        {
          ...commonSession,
          sessionId: "selector-b",
          apiEndpoint: "https://api-b.example.invalid",
          remoteNodePid: 9876,
          localPort: 29_981,
          cfHomeDir: join(homeDir, "selector-b-home"),
        },
      ],
    });

    const ambiguousStatus = await runCliCommand(env, ["status", ...TARGET_ARGS]);
    expect(ambiguousStatus.code).not.toBe(0);
    expect(ambiguousStatus.stderr).toContain("SESSION_AMBIGUOUS");

    const statusByEndpoint = await runCliCommand(env, [
      "status",
      ...TARGET_ARGS,
      "--api-endpoint",
      "https://api-b.example.invalid",
    ]);
    expect(statusByEndpoint.code, statusByEndpoint.stderr).toBe(0);
    expect(JSON.parse(statusByEndpoint.stdout)).toMatchObject({ sessionId: "selector-b" });

    const statusByNodePid = await runCliCommand(env, [
      "status",
      ...TARGET_ARGS,
      "--node-pid",
      "9876",
    ]);
    expect(statusByNodePid.code, statusByNodePid.stderr).toBe(0);
    expect(JSON.parse(statusByNodePid.stdout)).toMatchObject({ sessionId: "selector-b" });

    const ambiguousStop = await runCliCommand(env, ["stop", ...TARGET_ARGS]);
    expect(ambiguousStop.code).not.toBe(0);
    expect(ambiguousStop.stderr).toContain("SESSION_AMBIGUOUS");

    const stopByEndpoint = await runCliCommand(env, [
      "stop",
      ...TARGET_ARGS,
      "--api-endpoint",
      "https://api-a.example.invalid",
    ]);
    expect(stopByEndpoint.code, stopByEndpoint.stderr).toBe(0);
    expect(stopByEndpoint.stdout).toContain("Stop requested for session selector-a");

    const stopByNodePid = await runCliCommand(env, [
      "stop",
      ...TARGET_ARGS,
      "--node-pid",
      "9876",
    ]);
    expect(stopByNodePid.code, stopByNodePid.stderr).toBe(0);
    expect(stopByNodePid.stdout).toContain("Stop requested for session selector-b");
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User can choose a preferred local port for a fake-backed session", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, ["start", ...TARGET_ARGS, "--port", "20555"], 10_000);
    expect(session.localPort).toBe(20_555);
    await expect(canConnect(session.localPort, 1_000)).resolves.toBe(true);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("User can target a non-default remote inspector port end to end", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, [
      "start",
      ...TARGET_ARGS,
      "--remote-port",
      "9230",
    ], 10_000);
    const state = await readState(homeDir) as DebuggerStateForTest;
    expect(state.sessions).toContainEqual(expect.objectContaining({
      remotePort: 9230,
    }));
    const commands = await readFakeCommands(homeDir);
    expect(commands.some((command) =>
      command.includes(`-L ${session?.localPort.toString() ?? ""}:localhost:9230`)
    )).toBe(true);
    expect(commands.some((command) => command.includes("inspector_port_hex=240E"))).toBe(true);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("User can use v2 state without modifying legacy v1 artifacts", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  const legacyStatePath = join(homeDir, SAPTOOLS_DIR_NAME, "cf-debugger-state.json");
  const legacyLockPath = join(homeDir, SAPTOOLS_DIR_NAME, "cf-debugger-state.lock");
  const legacyHome = join(homeDir, SAPTOOLS_DIR_NAME, "cf-debugger-homes", "legacy-session");
  const legacySentinel = join(legacyHome, "sentinel.txt");
  const legacyState = `${JSON.stringify({
    version: "1",
    sessions: [{
      sessionId: "legacy-session", pid: process.pid, controllerPid: process.pid,
      hostname: hostname(), region: "eu10", org: "org-a", space: "dev", app: "demo-app",
      process: "web", instance: 0,
      apiEndpoint: "https://api.example.invalid", localPort: 29_999, remotePort: 9229,
      cfHomeDir: legacyHome, startedAt: "2026-01-01T00:00:00.000Z", status: "starting",
    }],
    sentinel: "legacy",
  }, null, 2)}\n`;
  const legacyLock = "legacy-lock-sentinel\n";
  let session: StartedSession | undefined;

  try {
    await mkdir(legacyHome, { recursive: true });
    await writeFile(legacyStatePath, legacyState, "utf8");
    await writeFile(legacyLockPath, legacyLock, "utf8");
    await writeFile(legacySentinel, "legacy-home\n", "utf8");

    session = await startCli(env, ["start", ...TARGET_ARGS], 10_000);
    const stop = await runCliCommand(env, ["stop", ...TARGET_ARGS]);
    expect(stop.code, stop.stderr).toBe(0);
    await waitForCliExit(session.child);

    await expect(readFile(legacyStatePath, "utf8")).resolves.toBe(legacyState);
    await expect(readFile(legacyLockPath, "utf8")).resolves.toBe(legacyLock);
    await expect(readFile(legacySentinel, "utf8")).resolves.toBe("legacy-home\n");
    const v2State = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(v2State?.sessions ?? []).toEqual([]);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("User can target a process instance and explicit remote Node PID", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    const target = [...TARGET_ARGS, "--process", "worker", "--instance", "2"];
    session = await startCli(env, ["start", ...target, "--node-pid", "9876"], 10_000);
    expect(session.stdout()).toContain("Node PID:    9876");

    const status = await runCliCommand(env, ["status", ...target]);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      process: "worker",
      instance: 2,
      remoteNodePid: 9876,
    });

    const commands = await readFakeCommands(homeDir);
    expect(
      commands.some((command) =>
        command.includes("ssh demo-app --process worker -i 2 --disable-pseudo-tty -c") &&
        command.includes("requested_node_pid=9876"),
      ),
    ).toBe(true);
    expect(
      commands.some((command) =>
        command.includes("ssh demo-app --process worker -i 2 -N -L"),
      ),
    ).toBe(true);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("User can stop a fake-backed session by session id", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, ["start", ...TARGET_ARGS], 10_000);
    const state = (await readState(homeDir)) as
      | { sessions?: readonly { sessionId: string }[] }
      | undefined;
    const sessionId = state?.sessions?.[0]?.sessionId;
    expect(sessionId).toBeDefined();
    if (sessionId === undefined) {
      return;
    }

    const stop = await runCliCommand(env, ["stop", "--session-id", sessionId]);
    expect(stop.code, stop.stderr).toBe(0);
    await waitForCliExit(session.child);

    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("User can force-forget an unverifiable tunnel without signalling its port owner", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, ["start", ...TARGET_ARGS], 10_000);
    await expect(canConnect(session.localPort, 1_000)).resolves.toBe(true);

    const state = (await readState(homeDir)) as DebuggerStateForTest | undefined;
    const storedSession = state?.sessions[0];
    expect(storedSession).toBeDefined();
    if (state === undefined || storedSession === undefined) {
      return;
    }

    const stalePid = 2_147_483_600;
    await writeState(homeDir, {
      ...state,
      sessions: [{ ...storedSession, pid: stalePid, tunnelPid: stalePid }],
    });

    const stop = await runCliCommand(env, ["stop", "--session-id", storedSession.sessionId]);
    expect(stop.code).not.toBe(0);
    expect(stop.stderr).toContain("TUNNEL_OWNERSHIP_UNVERIFIED");
    await expect(canConnect(session.localPort, 500)).resolves.toBe(true);
    // stop --all names the code of an entry that failed, as a single stop does.
    const stopAll = await runCliCommand(env, ["stop", "--all"]);
    expect(stopAll.code, stopAll.stderr).toBe(1);
    expect(stopAll.stderr).toContain(
      `Failed ${storedSession.sessionId} (demo-app) [TUNNEL_OWNERSHIP_UNVERIFIED]: `,
    );

    const forced = await runCliCommand(env, [
      "stop",
      "--session-id",
      storedSession.sessionId,
      "--force",
    ]);
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.stderr).toContain("No unverified process was signalled");
    expect(forced.stdout).toContain(`Removed forced stale session ${storedSession.sessionId}`);
    await expect(canConnect(session.localPort, 500)).resolves.toBe(true);
    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});


test("User can remove a stale session by session id", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);

  try {
    await writeState(homeDir, {
      version: "2",
      sessions: [
        {
          sessionId: "stale-session",
          pid: 2_147_483_600,
          controllerPid: 2_147_483_600,
          tunnelPid: 2_147_483_600,
          hostname: (await import("node:os")).hostname(),
          region: "eu10",
          org: "org-a",
          space: "dev",
          app: "demo-app",
          process: "web",
          instance: 0,
          apiEndpoint: "https://api.example.com",
          localPort: 20_009,
          remotePort: 9229,
          cfHomeDir: join(homeDir, "stale-home"),
          startedAt: new Date().toISOString(),
          status: "ready",
        },
      ],
    });

    const stop = await runCliCommand(env, ["stop", "--session-id", "stale-session"]);
    expect(stop.code, stop.stderr).toBe(0);
    expect(stop.stdout).toContain("Removed stale session stale-session");

    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User can clear multiple fake-backed sessions with stop all", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  const sessions: StartedSession[] = [];

  try {
    const [portA, portB] = await Promise.all([findFreeLocalPort(), findFreeLocalPort()]);
    sessions.push(
      await startCli(env, [
        "start", ...targetArgs("demo-app-a"), "--port", portA.toString(),
      ], 10_000),
      await startCli(env, [
        "start", ...targetArgs("demo-app-b"), "--port", portB.toString(),
      ], 10_000),
    );

    const stop = await runCliCommand(env, ["stop", "--all"]);
    expect(stop.code, stop.stderr).toBe(0);
    expect(stop.stdout).toContain(
      "Stop summary: 2 stopped, 0 forced, 0 stale, 0 pending, 0 failed.",
    );
    const ownerExits = await Promise.all(
      sessions.map(async (started) => await waitForCliExit(started.child)),
    );
    expect(ownerExits.map((result) => result.code)).toEqual([0, 0]);

    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
  } finally {
    await Promise.all(sessions.map(async (started) => {
      await stopCli(started.child);
    }));
    await cleanupHome(homeDir);
  }
});

test("User can see empty status and missing stop results", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);

  try {
    const status = await runCliCommand(env, ["status", ...TARGET_ARGS]);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toBeNull();

    const stop = await runCliCommand(env, ["stop", ...TARGET_ARGS]);
    expect(stop.code).toBe(1);
    expect(stop.stderr).toContain("pass --session-id or an exact key");
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User cannot widen a scoped stop into stop --all", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);

  try {
    for (const args of [
      ["stop", "demo-app", "--all"],
      ["stop", "--session-id", "session-a", "--all"],
      ["stop", "--process", "web", "--all"],
    ]) {
      const result = await runCliCommand(env, args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("UNSAFE_INPUT");
      expect(result.stderr).toContain("--all cannot be combined");
      expect(result.stdout).not.toContain("Stop summary");
    }
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User can see duplicate-session protection before a second tunnel starts", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, ["start", ...TARGET_ARGS], 10_000);
    const duplicate = await runCliCommand(env, ["start", ...TARGET_ARGS]);
    expect(duplicate.code).not.toBe(0);
    expect(duplicate.stderr).toContain("SESSION_ALREADY_RUNNING");
    // Another spelling of the session's API endpoint is the same landscape, not a second session.
    const respelled = await runCliCommand(env, [
      "start", ...TARGET_ARGS, "--api-endpoint", "HTTPS://API.cf.eu10.hana.ondemand.com:443/",
    ]);
    expect(respelled.code).not.toBe(0);
    expect(respelled.stderr).toContain("SESSION_ALREADY_RUNNING");
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("A CLI that cannot name the layer disabling SSH never enables SSH or restarts", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_SSH_DISABLED_ONCE: "1" });

  try {
    const result = await runCliCommand(env, [
      "start",
      ...TARGET_ARGS,
      "--allow-ssh-enable-restart",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("SSH_STATE_UNKNOWN");
    expect(result.stderr).toContain("cf space-ssh-allowed dev");
    const commands = await readFakeCommands(homeDir);
    expect(commands).toContain("ssh-enabled demo-app");
    expect(commands).not.toContain("enable-ssh demo-app");
    expect(commands).not.toContain("restart demo-app");
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User must explicitly permit SSH enable and restart, and sees disabled app SSH rather than a role problem", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_SSH_DISABLED_ONCE: "1",
    CF_DEBUGGER_FAKE_SSH_DISABLED_STYLE: "cf8",
  });

  try {
    const result = await runCliCommand(env, ["start", ...TARGET_ARGS]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("SSH_NOT_ENABLED");
    expect(result.stderr).not.toContain("SSH_PERMISSION_DENIED");
    expect(result.stderr).toContain("--allow-ssh-enable-restart");
    expect(result.stderr).toContain("`cf login -a https://");
    expect(result.stderr).toContain(
      " -o org-a -s dev && cf enable-ssh demo-app && cf restart demo-app`",
    );
    const commands = await readFakeCommands(homeDir);
    expect(commands).toContain("ssh-enabled demo-app");
    expect(commands).not.toContain("enable-ssh demo-app");
    expect(commands).not.toContain("restart demo-app");
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User can recover CF CLI v7+ disabled app SSH with explicit restart permission", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_SSH_DISABLED_ONCE: "1",
    CF_DEBUGGER_FAKE_SSH_DISABLED_STYLE: "cf8",
  });
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, [
      "start",
      ...TARGET_ARGS,
      "--allow-ssh-enable-restart",
    ], 10_000);
    await expect(canConnect(session.localPort, 1_000)).resolves.toBe(true);
    const commands = await readFakeCommands(homeDir);
    expect(commands.filter((command) => command === "enable-ssh demo-app")).toHaveLength(1);
    expect(commands.filter((command) => command === "restart demo-app")).toHaveLength(1);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("A space SSH policy is reported without mutating the app even with restart permission", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_SSH_DISABLED_ONCE: "1",
    CF_DEBUGGER_FAKE_SSH_DISABLED_STYLE: "cf8",
    CF_DEBUGGER_FAKE_SSH_DISABLED_SCOPE: "space",
  });

  try {
    const result = await runCliCommand(env, [
      "start",
      ...TARGET_ARGS,
      "--allow-ssh-enable-restart",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("SSH_POLICY_DISABLED");
    expect(result.stderr).toContain("cf allow-space-ssh dev");
    const commands = await readFakeCommands(homeDir);
    expect(commands).not.toContain("enable-ssh demo-app");
    expect(commands).not.toContain("restart demo-app");
  } finally {
    await cleanupHome(homeDir);
  }
});

for (const guard of [
  {
    name: "CF_DEBUGGER_ALLOW_RESTART=0 overrides the positive restart flag",
    env: { CF_DEBUGGER_ALLOW_RESTART: "0" },
    args: ["--allow-ssh-enable-restart"],
  },
  {
    name: "--no-ssh-enable-restart overrides CF_DEBUGGER_ALLOW_RESTART=1",
    env: { CF_DEBUGGER_ALLOW_RESTART: "1" },
    args: ["--no-ssh-enable-restart"],
  },
] as const) {
  test(guard.name, async () => {
    const homeDir = await createIsolatedHome();
    const env = createFakeEnv(homeDir, {
      CF_DEBUGGER_FAKE_SSH_DISABLED_ONCE: "1",
      CF_DEBUGGER_FAKE_SSH_DISABLED_STYLE: "cf8",
      ...guard.env,
    });

    try {
      const result = await runCliCommand(env, ["start", ...TARGET_ARGS, ...guard.args]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("SSH_NOT_ENABLED");
      const commands = await readFakeCommands(homeDir);
      expect(commands).not.toContain("enable-ssh demo-app");
      expect(commands).not.toContain("restart demo-app");
    } finally {
      await cleanupHome(homeDir);
    }
  });
}

test("User can start a default web tunnel with a CF CLI v6-compatible argument set", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_CF_V6: "1" });
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, ["start", ...TARGET_ARGS], 10_000);
    const sshCommands = (await readFakeCommands(homeDir)).filter((command) =>
      command.startsWith("ssh ")
    );
    expect(sshCommands.length).toBeGreaterThan(0);
    expect(sshCommands.every((command) => !command.includes("--process"))).toBe(true);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("User can see an explicit Node PID restart rejected before app mutation", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_SSH_DISABLED_ONCE: "1",
    CF_DEBUGGER_FAKE_SSH_DISABLED_STYLE: "cf8",
  });

  try {
    const result = await runCliCommand(env, [
      "start",
      ...TARGET_ARGS,
      "--node-pid",
      "9876",
      "--allow-ssh-enable-restart",
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("NODE_PID_RESTART_UNSAFE");

    const commands = await readFakeCommands(homeDir);
    expect(commands).not.toContain("enable-ssh demo-app");
    expect(commands).not.toContain("restart demo-app");
    expect(commands.filter((command) => command.startsWith("ssh "))).toHaveLength(1);
  } finally {
    await cleanupHome(homeDir);
  }
});

test("User can stop startup without leaving an unmanaged tunnel", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const tunnelMarker = join(homeDir, "tunnel-started.marker");
  const tunnelPort = await findFreeLocalPort();
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_TUNNEL_MARKER: tunnelMarker,
    CF_DEBUGGER_FAKE_TUNNEL_NEVER_READY: "1",
  });
  const running = spawnCli(env, [
    "start", ...TARGET_ARGS, "--port", tunnelPort.toString(),
  ]);

  try {
    await waitForFile(tunnelMarker, 10_000);
    const state = (await readState(homeDir)) as DebuggerStateForTest | undefined;
    const starting = state?.sessions[0];
    expect(starting).toMatchObject({ status: "tunneling" });
    if (starting === undefined) {
      return;
    }

    const stop = await runCliCommand(env, ["stop", "--session-id", starting.sessionId]);
    expect(stop.code, stop.stderr).toBe(0);
    expect(stop.stdout).toContain(`Stop requested for session ${starting.sessionId}`);

    await waitForCliExitWithin(running.child, 10_000);
    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
    await expect(access(starting.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(canConnect(starting.localPort, 500)).resolves.toBe(false);
  } finally {
    await stopCli(running.child);
    await cleanupHome(homeDir);
  }
});

test("A closed terminal (SIGHUP) stops a ready session even when its output can no longer be written", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    const port = await findFreeLocalPort();
    session = await startCli(env, ["start", ...TARGET_ARGS, "--port", port.toString()], 10_000);
    const ready = ((await readState(homeDir)) as DebuggerStateForTest | undefined)?.sessions[0];
    expect(ready).toMatchObject({ status: "ready" });
    if (ready === undefined) {
      return;
    }

    // A hung-up terminal cannot be written to, so the orderly stop must not depend on output.
    session.child.stdout?.destroy();
    session.child.stderr?.destroy();
    session.child.kill("SIGHUP");

    expect((await waitForCliExitWithin(session.child, 10_000)).code).toBe(129);
    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
    await expect(access(ready.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(canConnect(session.localPort, 500)).resolves.toBe(false);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("A stop signal that lands while the ready state is being written still stops the session", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const marker = join(homeDir, "ready-write.marker");
  const env = createFakeEnv(homeDir, {
    NODE_OPTIONS: `--import ${READY_WRITE_DELAY_PATH}`,
    CF_DEBUGGER_TEST_READY_WRITE_MARKER: marker,
  });
  const port = await findFreeLocalPort();
  const running = spawnCli(env, ["start", ...TARGET_ARGS, "--port", port.toString()]);

  try {
    await waitForFile(marker, 10_000);
    const starting = ((await readState(homeDir)) as DebuggerStateForTest | undefined)?.sessions[0];
    expect(starting).toMatchObject({ status: "tunneling" });
    if (starting === undefined) {
      return;
    }

    running.child.kill("SIGHUP");

    expect((await waitForCliExitWithin(running.child, 10_000)).code).toBe(129);
    expect(running.stdout()).not.toContain("Debugger ready for ");
    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
    await expect(access(starting.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(canConnect(starting.localPort, 500)).resolves.toBe(false);
  } finally {
    await stopCli(running.child);
    await cleanupHome(homeDir);
  }
});

test("A closed terminal (SIGHUP) during startup leaves no unmanaged tunnel", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const tunnelMarker = join(homeDir, "tunnel-started.marker");
  const tunnelPort = await findFreeLocalPort();
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_TUNNEL_MARKER: tunnelMarker,
    CF_DEBUGGER_FAKE_TUNNEL_NEVER_READY: "1",
  });
  const running = spawnCli(env, ["start", ...TARGET_ARGS, "--port", tunnelPort.toString()]);

  try {
    await waitForFile(tunnelMarker, 10_000);
    const starting = ((await readState(homeDir)) as DebuggerStateForTest | undefined)?.sessions[0];
    expect(starting).toMatchObject({ status: "tunneling" });
    if (starting === undefined) {
      return;
    }

    running.child.kill("SIGHUP");

    expect((await waitForCliExitWithin(running.child, 10_000)).code).toBe(129);
    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
    await expect(access(starting.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
    // The never-ready fake tunnel never listens, so prove its process is gone rather than its port.
    expect(await processesWithArgument(`${tunnelPort.toString()}:localhost:`)).toEqual([]);
  } finally {
    await stopCli(running.child);
    await cleanupHome(homeDir);
  }
});

async function waitForSessionStatus(
  homeDir: string,
  status: string,
  timeoutMs: number,
): Promise<DebuggerStateForTest["sessions"][number]> {
  let session: DebuggerStateForTest["sessions"][number] | undefined;
  await expect.poll(async () => {
    session = ((await readState(homeDir)) as DebuggerStateForTest | undefined)?.sessions[0];
    return session?.status;
  }, { timeout: timeoutMs }).toBe(status);
  if (session === undefined) {
    throw new Error(`Session did not reach ${status}`);
  }
  return session;
}

// Processes whose argv carries the given fragment, such as a fake tunnel's "-L <port>:localhost:".
async function processesWithArgument(fragment: string): Promise<readonly number[]> {
  if (process.platform !== "linux") {
    return [];
  }
  const pids: number[] = [];
  for (const entry of await readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const cmdline = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "");
    if (cmdline.split("\0").some((argument) => argument.includes(fragment))) {
      pids.push(Number(entry));
    }
  }
  return pids;
}

test("A closed stdout (piped into head) never keeps the controller from cleaning up", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  const port = await findFreeLocalPort();
  const running = spawnCli(env, ["start", ...TARGET_ARGS, "--verbose", "--port", port.toString()]);
  // Like `| head -1`: the reader is gone while status lines are still being written.
  running.child.stdout.destroy();

  try {
    const ready = await waitForSessionStatus(homeDir, "ready", 10_000);
    running.child.kill("SIGINT");

    expect((await waitForCliExitWithin(running.child, 10_000)).code).toBe(130);
    const finalState = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(finalState?.sessions ?? []).toEqual([]);
    await expect(access(ready.cfHomeDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(canConnect(ready.localPort, 500)).resolves.toBe(false);
  } finally {
    await stopCli(running.child);
    await cleanupHome(homeDir);
  }
});

test("Org and space are borrowed from the current cf target only for a session on its API endpoint", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const ambientCfHome = join(homeDir, "ambient-cf");
  await mkdir(ambientCfHome, { recursive: true });
  const targetAmbient = async (apiEndpoint: string): Promise<void> => {
    await writeFile(join(ambientCfHome, "fake-cf-state.json"), JSON.stringify({
      apiEndpoint,
      org: "ambient-org",
      space: "ambient-space",
    }), "utf8");
  };
  const env = createFakeEnv(homeDir, { CF_HOME: ambientCfHome });
  let session: StartedSession | undefined;

  try {
    await targetAmbient("https://api.cf.us10.hana.ondemand.com");
    const otherRegion = await runCliCommand(env, ["start", "demo-app", "--region", "eu10"]);
    expect(otherRegion.code, otherRegion.stderr).toBe(1);
    expect(otherRegion.stderr).toContain(
      "Error [UNSAFE_INPUT]: The current cf target is on https://api.cf.us10.hana.ondemand.com, " +
        "but this session uses https://api.cf.eu10.hana.ondemand.com",
    );

    await targetAmbient("https://api.cf.eu10.hana.ondemand.com");
    const otherEndpoint = await runCliCommand(env, [
      "start", "demo-app", "--region", "eu10", "--api-endpoint", "https://api.cf.eu10-004.hana.ondemand.com",
    ]);
    expect(otherEndpoint.code, otherEndpoint.stderr).toBe(1);
    expect(otherEndpoint.stderr).toContain("but this session uses https://api.cf.eu10-004.hana.ondemand.com");
    // status and stop validate the endpoint as start does, before reading the target, and never
    // echo its secrets.
    for (const command of ["status", "stop"]) {
      const secretEndpoint = await runCliCommand(env, [
        command, "demo-app", "--api-endpoint", "https://alice:s3cret-pass@api.example.com/p?token=s3cret-token",
      ]);
      expect(secretEndpoint.code, secretEndpoint.stderr).toBe(1);
      expect(secretEndpoint.stderr).toContain(
        "Error [UNSAFE_INPUT]: Invalid --api-endpoint \"https://<redacted>\": it must not embed userinfo",
      );
      expect(secretEndpoint.stderr).not.toContain("s3cret");
    }
    // Another spelling of the target's own endpoint is the same landscape: its region is known and
    // its org and space may be borrowed.
    await targetAmbient("https://api.cf.eu10.hana.ondemand.com:443");
    for (const args of [["status", "demo-app"], ["status", "demo-app", "--region", "eu10"]]) {
      const respelled = await runCliCommand(env, args);
      expect(respelled.code, respelled.stderr).toBe(0);
      expect(respelled.stdout.trim()).toBe("null");
    }
    // The current target's endpoint is whatever cf was configured with; no message repeats its
    // credentials, whether it names another landscape or no known region at all.
    await targetAmbient("https://alice:s3cret-pass@api.cf.us10.hana.ondemand.com");
    const otherLandscape = await runCliCommand(env, ["status", "demo-app", "--region", "eu10"]);
    expect(otherLandscape.code, otherLandscape.stderr).toBe(1);
    expect(otherLandscape.stderr).toContain("The current cf target is on https://<redacted>, but");
    await targetAmbient("https://alice:s3cret-pass@private-cf.example.com/tenant?token=s3cret-token");
    const unknownRegion = await runCliCommand(env, ["status", "demo-app"]);
    expect(unknownRegion.code, unknownRegion.stderr).toBe(1);
    expect(unknownRegion.stderr).toContain("Current CF API endpoint \"https://<redacted>\" does not match");
    for (const result of [otherLandscape, unknownRegion]) {
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/alice|s3cret|tenant/);
    }
    // Only the ambient target was read; nothing logged in or targeted a mixed scope.
    expect(await readFakeCommands(homeDir)).toEqual([
      "target", "target", "target", "target", "target", "target",
    ]);

    // A private landscape keeps borrowing when the session uses the current target's own endpoint.
    await targetAmbient("https://api.cf.private.example.com");
    session = await startCli(env, [
      "start", "demo-app", "--region", "custom", "--api-endpoint", "https://api.cf.private.example.com",
    ], 10_000);
    const ready = ((await readState(homeDir)) as DebuggerStateForTest | undefined)?.sessions[0];
    expect(ready).toMatchObject({ org: "ambient-org", space: "ambient-space", status: "ready" });
    // status finds the session under any spelling of its endpoint.
    const found = await runCliCommand(env, [
      "status", "demo-app", "--region", "custom", "--api-endpoint", "HTTPS://API.cf.private.example.com:443/",
    ]);
    expect(found.code, found.stderr).toBe(0);
    expect(found.stdout).toContain(`"sessionId": "${ready?.sessionId ?? "missing"}"`);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("The long-lived tunnel process inherits no SAP or CF credentials", async () => {
  test.skip(process.platform !== "linux", "reads the tunnel's environment from /proc");
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, {
    CF_USERNAME: "ambient-user@example.com",
    CF_PASSWORD: "ambient-opaque-value",
  });
  let session: StartedSession | undefined;

  try {
    const port = await findFreeLocalPort();
    session = await startCli(env, ["start", ...TARGET_ARGS, "--port", port.toString()], 10_000);
    const ready = ((await readState(homeDir)) as DebuggerStateForTest | undefined)?.sessions[0];
    const tunnelPid = ready?.tunnelPid ?? 0;
    expect(tunnelPid).toBeGreaterThan(0);

    const environ = (await readFile(`/proc/${tunnelPid.toString()}/environ`, "utf8")).split("\0");
    const names = environ.map((entry) => entry.slice(0, Math.max(0, entry.indexOf("="))));
    for (const name of ["SAP_EMAIL", "SAP_PASSWORD", "CF_USERNAME", "CF_PASSWORD"]) {
      expect(names, name).not.toContain(name);
    }
    expect(environ.join("\n")).not.toContain("opaque-value");
    expect(names).toContain("CF_HOME");
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("Explicit empty or padded --region, --org and --space values fail before any cf call", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  const explicit = (region: string, org: string, space: string): readonly string[] => [
    "--region", region, "--org", org, "--space", space, "--app", "demo-app",
  ];
  const cases: readonly (readonly [readonly string[], string])[] = [
    [["start", ...explicit("eu10", "", "dev")], "--org must not be empty"],
    [["start", ...explicit("eu10", "org-a", "  ")], "--space must not be empty"],
    [["start", ...explicit("", "org-a", "dev")], "--region must not be empty"],
    [["start", "eu10/org-a/dev/demo-app", "--org", ""], "--org must not be empty"],
    [["start", ...explicit("eu10", " org-a", "dev")], "--org must not contain surrounding whitespace"],
    [["status", ...explicit("eu10", "", "dev")], "--org must not be empty"],
    [["stop", ...explicit("eu10", "org-a", "")], "--space must not be empty"],
    [["status", "--session-id", "any-session", "--org", ""], "--org must not be empty"],
    [["stop", "--session-id", "any-session", "--region", "  "], "--region must not be empty"],
    // status checks a key given beside --session-id exactly as stop does.
    [["status", "--session-id", "any-session", "--app", ""], "Missing required option --app or selector."],
    [
      ["status", "--session-id", "any-session", "--app", "demo-app", "--instance", "abc"],
      "--instance must be an integer.",
    ],
    [["status", "--session-id", "any-session", "--instance", "abc"], "--instance must be an integer."],
    [["stop", "--session-id", "any-session", "--node-pid", "abc"], "--node-pid must be an integer."],
    // Without --app or --session-id, stop still checks every key option it is given.
    [["stop", "--instance", "abc"], "--instance must be an integer."],
  ];

  try {
    for (const [args, message] of cases) {
      const result = await runCliCommand(env, args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toContain(`Error [UNSAFE_INPUT]: ${message}`);
    }
    // Beside --session-id a valid key selects nothing, so it never needs a current cf target.
    const status = await runCliCommand(env, ["status", "--session-id", "any-session", "--app", "demo-app"]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout.trim()).toBe("null");
    const stop = await runCliCommand(env, ["stop", "--session-id", "any-session", "--app", "demo-app"]);
    expect(stop.code, stop.stderr).toBe(1);
    expect(stop.stderr).toContain("Error [SESSION_NOT_FOUND]");
    // No value was filled from the shell's current cf target, and nothing ran against a target.
    expect(await readFakeCommands(homeDir)).toEqual([]);
  } finally {
    await cleanupHome(homeDir);
  }
});

test("A busy preferred port falls back to a free one with a warning", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  // Binding port 0 holds a port the moment it is chosen, so nothing can take it in between.
  const blocker = createServer();
  await new Promise<void>((resolvePromise) => {
    blocker.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = blocker.address();
  const busyPort = typeof address === "object" && address !== null ? address.port : 0;
  let session: StartedSession | undefined;

  try {
    session = await startCli(env, ["start", ...TARGET_ARGS, "--port", busyPort.toString()], 10_000);
    expect(session.localPort).not.toBe(busyPort);
    expect(session.stderr()).toContain(
      `[cf-debugger] warning: Preferred local port ${busyPort.toString()} is in use; ` +
        `using ${session.localPort.toString()} instead.`,
    );
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await new Promise<void>((resolvePromise) => {
      blocker.close(() => {
        resolvePromise();
      });
    });
    await cleanupHome(homeDir);
  }
});

test("A startup deadline whose cleanup cannot remove the session home exits 70 with both errors", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const homesRoot = join(homeDir, SAPTOOLS_DIR_NAME, "cf-debugger-homes-v2");
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_LOCK_HOME: "1",
    CF_DEBUGGER_FAKE_HANG_COMMAND: "app",
  });

  try {
    const result = await runCliCommand(env, ["start", ...TARGET_ARGS, "--startup-timeout", "1"]);
    expect(result.code, result.stderr).toBe(70);
    expect(result.stderr).toContain("Error [STARTUP_TIMEOUT]: ");
    expect(result.stderr).toContain(
      "Error: Debugger startup failed and resource cleanup was incomplete:\n  Error [CF_HOME_CLEANUP_FAILED]: ",
    );
  } finally {
    for (const sessionHome of await readdir(homesRoot).catch(() => [])) {
      await chmod(join(homesRoot, sessionHome, "locked"), 0o700).catch(() => undefined);
    }
    await cleanupHome(homeDir);
  }
});

test("The first stop signal decides the exit status of a ready session", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir);
  let session: StartedSession | undefined;

  try {
    const port = await findFreeLocalPort();
    session = await startCli(env, ["start", ...TARGET_ARGS, "--port", port.toString()], 10_000);
    const started = session;
    const stopping = new Promise<void>((resolvePromise) => {
      started.child.stdout?.on("data", () => {
        if (started.stdout().includes("Stopping debugger for ")) {
          resolvePromise();
        }
      });
    });
    started.child.kill("SIGTERM");
    await stopping;
    started.child.kill("SIGHUP");

    expect((await waitForCliExitWithin(started.child, 10_000)).code).toBe(143);
  } finally {
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("A stop that cannot delete the session's credential-bearing home exits 70", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const homesRoot = join(homeDir, SAPTOOLS_DIR_NAME, "cf-debugger-homes-v2");
  const env = createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_LOCK_HOME: "1" });
  let session: StartedSession | undefined;

  try {
    const port = await findFreeLocalPort();
    session = await startCli(env, ["start", ...TARGET_ARGS, "--port", port.toString()], 10_000);

    const stop = await runCliCommand(env, ["stop", ...TARGET_ARGS]);
    expect(stop.code, stop.stderr).toBe(70);
    expect(stop.stderr).toContain("could not be deleted");
    // The start whose session another terminal stopped reports the same incomplete cleanup.
    expect((await waitForCliExitWithin(session.child, 10_000)).code).toBe(70);

    // stop --all reports the same incomplete cleanup, although no entry failed.
    session = await startCli(env, ["start", ...TARGET_ARGS, "--port", port.toString()], 10_000);
    const stopAll = await runCliCommand(env, ["stop", "--all"]);
    expect(stopAll.code, stopAll.stderr).toBe(70);
    expect(stopAll.stdout).toContain("Stop summary: 1 stopped, 0 forced, 0 stale, 0 pending, 0 failed.");
    expect((await waitForCliExitWithin(session.child, 10_000)).code).toBe(70);
  } finally {
    for (const sessionHome of await readdir(homesRoot).catch(() => [])) {
      await chmod(join(homesRoot, sessionHome, "locked"), 0o700).catch(() => undefined);
    }
    if (session !== undefined) {
      await stopCli(session.child);
    }
    await cleanupHome(homeDir);
  }
});

test("A startup failure whose cleanup cannot remove the session home reports both and exits 70", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const homesRoot = join(homeDir, SAPTOOLS_DIR_NAME, "cf-debugger-homes-v2");
  const env = createFakeEnv(homeDir, {
    CF_DEBUGGER_FAKE_AUTH_FAIL: "1",
    CF_DEBUGGER_FAKE_LOCK_HOME: "1",
  });

  try {
    const result = await runCliCommand(env, ["start", ...TARGET_ARGS]);
    expect(result.code, result.stderr).toBe(70);
    expect(result.stderr).toContain("Error [CF_AUTH_FAILED]: ");
    expect(result.stderr).toContain(
      "Error: Debugger startup failed and resource cleanup was incomplete:\n  Error [CF_HOME_CLEANUP_FAILED]: ",
    );
    expect(result.stderr).toContain(homesRoot);
  } finally {
    // Unlock the left-behind home so the isolated HOME can be removed.
    for (const sessionHome of await readdir(homesRoot).catch(() => [])) {
      await chmod(join(homesRoot, sessionHome, "locked"), 0o700).catch(() => undefined);
    }
    await cleanupHome(homeDir);
  }
});

test("User can see validation and startup errors from the CLI", async () => {
  expect(existsSync(CLI_PATH)).toBe(true);
  expect(existsSync(FAKE_CF_PATH)).toBe(true);

  const homeDir = await createIsolatedHome();
  const missingCredsEnv = createFakeEnv(homeDir, {
    SAP_EMAIL: "",
    SAP_PASSWORD: "",
  });

  try {
    const invalidPort = await runCliCommand(missingCredsEnv, [
      "start",
      ...TARGET_ARGS,
      "--port",
      "70000",
    ]);
    expect(invalidPort.code).toBe(1);
    expect(invalidPort.stderr).toContain("--port must be from 1 to 65535");

    const invalidStartupTimeout = await runCliCommand(missingCredsEnv, [
      "start",
      ...TARGET_ARGS,
      "--startup-timeout",
      "1801",
    ]);
    expect(invalidStartupTimeout.code).toBe(1);
    expect(invalidStartupTimeout.stderr).toContain(
      "--startup-timeout must be a whole number of seconds from 1 to 1800",
    );

    const invalidTimeout = await runCliCommand(missingCredsEnv, [
      "start",
      ...TARGET_ARGS,
      "--timeout",
      "0",
    ]);
    expect(invalidTimeout.code).toBe(1);
    expect(invalidTimeout.stderr).toContain("--timeout must be a positive whole number of seconds");

    const invalidInstance = await runCliCommand(missingCredsEnv, [
      "start",
      ...TARGET_ARGS,
      "--instance",
      "1.5",
    ]);
    expect(invalidInstance.code).toBe(1);
    expect(invalidInstance.stderr).toContain("--instance must be an integer");

    const invalidRemotePort = await runCliCommand(missingCredsEnv, [
      "start",
      ...TARGET_ARGS,
      "--remote-port",
      "70000",
    ]);
    expect(invalidRemotePort.code).toBe(1);
    expect(invalidRemotePort.stderr).toContain("--remote-port must be from 1 to 65535");

    const invalidNodePid = await runCliCommand(missingCredsEnv, [
      "start",
      ...TARGET_ARGS,
      "--node-pid",
      "12x",
    ]);
    expect(invalidNodePid.code).toBe(1);
    expect(invalidNodePid.stderr).toContain("--node-pid must be an integer");

    const missingCreds = await runCliCommand(missingCredsEnv, ["start", ...TARGET_ARGS]);
    expect(missingCreds.code).toBe(1);
    expect(missingCreds.stderr).toContain("MISSING_CREDENTIALS");

    const timeoutEnv = createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_TUNNEL_NEVER_READY: "1" });
    const timeout = await runCliCommand(timeoutEnv, [
      "start",
      ...TARGET_ARGS,
      "--timeout",
      "1",
    ]);
    expect(timeout.code).toBe(1);
    expect(timeout.stderr).toContain("TUNNEL_NOT_READY");

    const authFailure = await runCliCommand(
      createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_AUTH_FAIL: "1" }),
      ["start", ...TARGET_ARGS],
    );
    expect(authFailure.code).toBe(1);
    expect(authFailure.stderr).toContain("CF_AUTH_FAILED");

    const signalFailure = await runCliCommand(
      createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_SIGNAL_FAIL: "1" }),
      ["start", ...TARGET_ARGS],
    );
    expect(signalFailure.code).toBe(1);
    expect(signalFailure.stderr).toContain("USR1_SIGNAL_FAILED");
  } finally {
    await cleanupHome(homeDir);
  }
});

test("Overall startup deadline bounds a hanging CF command", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_HANG_COMMAND: "api" });
  const startedAt = Date.now();

  try {
    const result = await runCliCommand(env, [
      "start",
      ...TARGET_ARGS,
      "--startup-timeout",
      "1",
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("STARTUP_TIMEOUT");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    const state = (await readState(homeDir)) as { sessions?: readonly unknown[] } | undefined;
    expect(state?.sessions ?? []).toEqual([]);
  } finally {
    await cleanupHome(homeDir);
  }
});

test("Overall startup deadline includes ambient CF target discovery", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_HANG_COMMAND: "target" });
  const startedAt = Date.now();

  try {
    const result = await runCliCommand(env, [
      "start",
      "--app",
      "demo-app",
      "--startup-timeout",
      "1",
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("STARTUP_TIMEOUT");
    expect(result.stderr).toContain("current CF target discovery");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  } finally {
    await cleanupHome(homeDir);
  }
});

test("Rejected credentials are attempted exactly once", async () => {
  const homeDir = await createIsolatedHome();
  const env = createFakeEnv(homeDir, { CF_DEBUGGER_FAKE_AUTH_FAIL: "1" });

  try {
    const result = await runCliCommand(env, ["start", ...TARGET_ARGS]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("CF_AUTH_FAILED");
    const commands = await readFakeCommands(homeDir);
    expect(commands.filter((command) => command === "auth")).toHaveLength(1);
  } finally {
    await cleanupHome(homeDir);
  }
});
