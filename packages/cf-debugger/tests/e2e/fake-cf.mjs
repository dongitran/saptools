#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type, @typescript-eslint/no-unsafe-return, @typescript-eslint/restrict-template-expressions, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/restrict-plus-operands, @typescript-eslint/switch-exhaustiveness-check, @typescript-eslint/prefer-nullish-coalescing -- This is an executable Node.js fixture; keeping it as plain JS avoids a runtime transpiler in CLI E2E tests. */
import { Buffer } from "node:buffer";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import process from "node:process";
import { setInterval, setTimeout } from "node:timers";

const args = process.argv.slice(2);
const cfHome = process.env["CF_HOME"] ?? process.cwd();
const statePath = join(cfHome, "fake-cf-state.json");
const logPath = process.env["CF_DEBUGGER_FAKE_LOG"];
// CF CLI v7+ reports an app whose SSH flag is off with this generic authorization error.
const SSH_AUTHORIZATION_ERROR =
  "Error opening SSH connection: You are not authorized to perform the requested action.";
const SSH_DISABLED_REASONS = {
  app: "ssh is disabled for app",
  space: "ssh is disabled for space 'dev'",
  global: "ssh is disabled globally",
};

function sshDisabledOnce() {
  return process.env["CF_DEBUGGER_FAKE_SSH_DISABLED_ONCE"] === "1";
}

function cliV7Style() {
  return process.env["CF_DEBUGGER_FAKE_SSH_DISABLED_STYLE"] === "cf8";
}

function sshDisabledScope() {
  return process.env["CF_DEBUGGER_FAKE_SSH_DISABLED_SCOPE"] || "app";
}

function sshEnabledFor(state) {
  if (!sshDisabledOnce()) {
    return true;
  }
  // A space or platform policy keeps SSH off even after the app flag is turned on.
  return sshDisabledScope() === "app" && state.sshEnabled;
}

function sshEnabledOutput(app, enabled) {
  if (!cliV7Style()) {
    return enabled ? "SSH support is enabled\n" : "SSH support is disabled\n";
  }
  if (enabled) {
    return `ssh support is enabled for app '${app}'.\n`;
  }
  const reason = SSH_DISABLED_REASONS[sshDisabledScope()] ?? SSH_DISABLED_REASONS.app;
  return `ssh support is disabled for app '${app}'.\n${reason}\n`;
}

function logCommand() {
  if (logPath === undefined || logPath === "") {
    return;
  }
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${JSON.stringify({ args })}\n`, "utf8");
}

function readState() {
  if (!existsSync(statePath)) {
    return { signalAttempts: 0, sshEnabled: false };
  }
  return JSON.parse(readFileSync(statePath, "utf8"));
}

function writeState(state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function exitWithError(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function handleTunnel(tunnelArg) {
  if (tunnelArg === undefined) {
    exitWithError("missing tunnel argument");
  }

  const markerPath = process.env["CF_DEBUGGER_FAKE_TUNNEL_MARKER"];
  if (markerPath !== undefined && markerPath !== "") {
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(markerPath, "tunnel-started\n", "utf8");
  }

  if (process.env["CF_DEBUGGER_FAKE_TUNNEL_NEVER_READY"] === "1") {
    setInterval(() => {
      void process.uptime();
    }, 60_000);
    return;
  }

  const localPort = Number.parseInt(tunnelArg.split(":")[0] ?? "", 10);
  if (Number.isNaN(localPort)) {
    exitWithError(`invalid tunnel argument: ${tunnelArg}`);
  }

  const server = createServer((request, response) => {
    if (request.url !== "/json/list") {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.stringify([{
      id: "fake-inspector",
      webSocketDebuggerUrl: "ws://127.0.0.1:9229/fake-inspector",
    }]);
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });
    response.end(body);
  });
  const close = () => {
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(0);
    }, 500).unref();
  };

  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  server.on("error", (error) => {
    exitWithError(error.message);
  });
  server.listen(localPort, "127.0.0.1");
}

function selectedNodePid() {
  const commandIndex = args.indexOf("-c");
  const command = commandIndex < 0 ? "" : (args[commandIndex + 1] ?? "");
  const requested = /^requested_node_pid=(\d*)$/m.exec(command)?.[1];
  return requested === undefined || requested === "" ? "4312" : requested;
}

function writeInspectorMarkers() {
  const nodePid = selectedNodePid();
  process.stdout.write(
    [
      `saptools-inspector-node-pid=${nodePid}`,
      `saptools-inspector-owner-pid=${nodePid}`,
      "saptools-inspector-ready",
      "",
    ].join("\n"),
  );
}

function handleSsh() {
  if (process.env["CF_DEBUGGER_FAKE_CF_V6"] === "1" && args.includes("--process")) {
    exitWithError("Incorrect Usage: unknown flag --process");
  }
  if (args.includes("-N")) {
    handleTunnel(args[args.indexOf("-L") + 1]);
    return;
  }

  if (process.env["CF_DEBUGGER_FAKE_SIGNAL_FAIL"] === "1") {
    exitWithError("no node process");
  }

  const state = readState();
  const nextState = {
    ...state,
    signalAttempts: state.signalAttempts + 1,
  };
  writeState(nextState);

  // Real CF keeps refusing until SSH is enabled; a policy keeps refusing even after `enable-ssh`.
  if (sshDisabledOnce() && !sshEnabledFor(state)) {
    if (cliV7Style()) {
      process.stdout.write("FAILED\n");
    }
    exitWithError(cliV7Style() ? SSH_AUTHORIZATION_ERROR : "SSH support is disabled");
  }
  writeInspectorMarkers();
}

function handleCommand() {
  const command = args[0];
  if (process.env["CF_DEBUGGER_FAKE_HANG_COMMAND"] === command) {
    setInterval(() => {
      void process.uptime();
    }, 60_000);
    return;
  }
  switch (command) {
    case "api": {
      writeState({ ...readState(), apiEndpoint: args[1] ?? "" });
      return;
    }
    case "target": {
      const state = readState();
      if (!args.includes("-o") && !args.includes("-s")) {
        if (!state.apiEndpoint || !state.org || !state.space) {
          exitWithError("No org or space targeted");
        }
        process.stdout.write(
          [
            `API endpoint:   ${state.apiEndpoint}`,
            "API version:    3.156.0",
            "user:           e2e@example.com",
            `org:            ${state.org}`,
            `space:          ${state.space}`,
            "",
          ].join("\n"),
        );
        return;
      }
      writeState({
        ...state,
        org: args[args.indexOf("-o") + 1] ?? "",
        space: args[args.indexOf("-s") + 1] ?? "",
      });
      return;
    }
    case "restart": {
      return;
    }
    case "auth": {
      if ((process.env["CF_USERNAME"] ?? "") === "" || (process.env["CF_PASSWORD"] ?? "") === "") {
        exitWithError("missing auth environment");
      }
      if (process.env["CF_DEBUGGER_FAKE_LOCK_HOME"] === "1") {
        // A read-only directory holding a token-like file makes the session home undeletable.
        const locked = join(cfHome, "locked");
        mkdirSync(locked, { recursive: true });
        writeFileSync(join(locked, "token"), "fake-token\n");
        chmodSync(locked, 0o500);
      }
      if (process.env["CF_DEBUGGER_FAKE_AUTH_FAIL"] === "1") {
        exitWithError("authentication failed");
      }
      return;
    }
    case "app": {
      if (process.env["CF_DEBUGGER_FAKE_APP_MISSING"] === "1") {
        exitWithError(`App '${args[1] ?? ""}' not found`);
      }
      process.stdout.write(args.includes("--guid")
        ? "00000000-0000-4000-8000-000000000000\n"
        : `name: ${args[1] ?? ""}\nstate: started\n`);
      return;
    }
    case "ssh-enabled": {
      process.stdout.write(sshEnabledOutput(args[1] ?? "", sshEnabledFor(readState())));
      return;
    }
    case "enable-ssh": {
      writeState({ ...readState(), sshEnabled: true });
      return;
    }
    case "ssh": {
      handleSsh();
      return;
    }
    case "orgs": {
      process.stdout.write("name\norg-a\n");
      return;
    }
    case "spaces": {
      process.stdout.write("name\ndev\n");
      return;
    }
    case "apps": {
      process.stdout.write(
        [
          "name               requested state   processes                      routes",
          "demo-app           started           web:1/1                         demo.example.com",
          "",
        ].join("\n"),
      );
      return;
    }
    default: {
      exitWithError(`unsupported fake cf command: ${command ?? ""}`);
    }
  }
}

logCommand();
handleCommand();
