// cspell:words retrnsmt
import type * as NodeFsPromises from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
}

interface ProcEntry {
  readonly name: string;
  isDirectory(): boolean;
}

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn<
    (file: string, args: readonly string[], options: object) => Promise<CommandOutput>
  >(),
  readFile: vi.fn<(path: string, encoding: string) => Promise<string>>(),
  readdir: vi.fn<
    (path: string, options?: { readonly withFileTypes?: boolean }) => Promise<readonly unknown[]>
  >(),
  readlink: vi.fn<(path: string) => Promise<string>>(),
}));

// The real execFile exposes its promise form through util.promisify.custom, which resolves
// with { stdout, stderr } and rejects with an error carrying code, stdout, and stderr.
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.execFileAsync }) };
});

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFsPromises>()),
  readdir: mocks.readdir,
  readFile: mocks.readFile,
  readlink: mocks.readlink,
}));

const { inspectListeningProcesses, inspectPortOwnership } = await import(
  "../../src/network/ports.js"
);

const PORT = 20_003;
const PORT_HEX = "4E23";
const TCP_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

function commandError(message: string, fields: Readonly<Record<string, unknown>>): Error {
  return Object.assign(new Error(message), { stdout: "", stderr: "", ...fields });
}

function missingCommand(command: string): Error {
  return commandError(`spawn ${command} ENOENT`, {
    code: "ENOENT",
    errno: -2,
    path: command,
    syscall: `spawn ${command}`,
  });
}

function timedOutCommand(command: string): Error {
  return commandError(`Command failed: ${command}`, { code: null, killed: true, signal: "SIGTERM" });
}

function fsError(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code, path });
}

function abortError(): Error {
  return Object.assign(new Error("The operation was aborted"), {
    code: "ABORT_ERR",
    name: "AbortError",
  });
}

function tcpRow(localAddress: string, state: string, inode: string): string {
  return `   0: ${localAddress} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

function tcpTable(...rows: readonly string[]): string {
  return [TCP_HEADER, ...rows, ""].join("\n");
}

function directory(name: string): ProcEntry {
  return { name, isDirectory: () => true };
}

function file(name: string): ProcEntry {
  return { name, isDirectory: () => false };
}

function stubProc(input: {
  readonly tables: Readonly<Record<string, string>>;
  readonly entries?: readonly ProcEntry[];
  readonly descriptors?: Readonly<Record<string, readonly string[]>>;
  readonly links?: Readonly<Record<string, string>>;
}): void {
  mocks.readFile.mockImplementation(async (path): Promise<string> => {
    const table = input.tables[path];
    if (table === undefined) {
      throw fsError("ENOENT", path);
    }
    return table;
  });
  mocks.readdir.mockImplementation(async (path): Promise<readonly unknown[]> => {
    if (path === "/proc") {
      return input.entries ?? [];
    }
    const descriptors = input.descriptors?.[path];
    if (descriptors === undefined) {
      throw fsError("EACCES", path);
    }
    return descriptors;
  });
  mocks.readlink.mockImplementation(async (path): Promise<string> => {
    const link = input.links?.[path];
    if (link === undefined) {
      throw fsError("ENOENT", path);
    }
    return link;
  });
}

function usePlatform(platform: NodeJS.Platform): void {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("listener ownership on Windows", () => {
  const netstat = [
    "  Proto  Local Address          Foreign Address        State           PID",
    `  TCP    127.0.0.1:${PORT.toString()}        0.0.0.0:0              LISTENING       812`,
    `  TCP    [::1]:${PORT.toString()}            [::]:0                 LISTENING       77`,
    `  TCP    127.0.0.1:${PORT.toString()}        127.0.0.1:50000        ESTABLISHED     900`,
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       4",
  ].join("\r\n");

  it("reads LISTENING owners from netstat and forwards the caller signal", async () => {
    usePlatform("win32");
    mocks.execFileAsync.mockResolvedValue({ stdout: netstat, stderr: "" });
    const controller = new AbortController();

    await expect(inspectListeningProcesses(PORT, controller.signal)).resolves.toEqual({
      status: "found",
      pids: [77, 812],
    });
    await expect(inspectPortOwnership(PORT, 812)).resolves.toEqual({
      status: "owned",
      pids: [77, 812],
    });
    expect(mocks.execFileAsync).toHaveBeenNthCalledWith(1, "netstat", ["-ano"], {
      signal: controller.signal,
      timeout: 5_000,
    });
    expect(mocks.execFileAsync).toHaveBeenNthCalledWith(2, "netstat", ["-ano"], {
      timeout: 5_000,
    });
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it("reports a port without a netstat LISTENING row as not listening", async () => {
    usePlatform("win32");
    mocks.execFileAsync.mockResolvedValue({ stdout: netstat, stderr: "" });

    await expect(inspectListeningProcesses(20_999)).resolves.toEqual({
      status: "not-listening",
      pids: [],
    });
  });

  it.each([
    ["is missing", missingCommand("netstat"), "ENOENT"],
    ["is killed by its timeout", timedOutCommand("netstat -ano"), "unknown error"],
  ])("returns an unverified ownership result when netstat %s", async (_name, error, detail) => {
    usePlatform("win32");
    mocks.execFileAsync.mockRejectedValue(error);

    await expect(inspectPortOwnership(PORT, 812)).resolves.toEqual({
      status: "unverified",
      reason: `Unable to inspect listening ports with netstat (${detail}).`,
    });
  });

  it("stops with ABORTED when the caller aborts while netstat runs", async () => {
    usePlatform("win32");
    const controller = new AbortController();
    mocks.execFileAsync.mockImplementation(async (): Promise<CommandOutput> => {
      controller.abort();
      throw abortError();
    });

    await expect(inspectListeningProcesses(PORT, controller.signal)).rejects.toMatchObject({
      code: "ABORTED",
    });
  });
});

describe("listener ownership with lsof", () => {
  it("returns unique sorted lsof PIDs and forwards the caller signal", async () => {
    usePlatform("linux");
    mocks.execFileAsync.mockResolvedValue({ stdout: "4321\n1234\n4321\n", stderr: "" });
    const controller = new AbortController();

    await expect(inspectListeningProcesses(PORT, controller.signal)).resolves.toEqual({
      status: "found",
      pids: [1_234, 4_321],
    });
    expect(mocks.execFileAsync).toHaveBeenCalledWith(
      "lsof",
      ["-nP", "-t", "-i", `tcp:${PORT.toString()}`, "-sTCP:LISTEN"],
      { signal: controller.signal, timeout: 5_000 },
    );
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it("treats a silent lsof exit status 1 on macOS as no listener", async () => {
    usePlatform("darwin");
    mocks.execFileAsync.mockRejectedValue(commandError("Command failed: lsof", { code: 1 }));

    await expect(inspectListeningProcesses(PORT)).resolves.toEqual({
      status: "not-listening",
      pids: [],
    });
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it.each([
    [
      "exits 1 with diagnostics",
      commandError("Command failed: lsof", {
        code: 1,
        stderr: "lsof: WARNING: can't stat() fuse file system /run/user/1000/doc\n",
      }),
      "1",
    ],
    ["is killed by its timeout", timedOutCommand("lsof"), "unknown error"],
  ])("returns an unverified result on macOS when lsof %s", async (_name, error, detail) => {
    usePlatform("darwin");
    mocks.execFileAsync.mockRejectedValue(error);

    await expect(inspectListeningProcesses(PORT)).resolves.toEqual({
      status: "unverified",
      reason: `lsof could not inspect the listening port (${detail}).`,
    });
  });
});

describe("listener ownership through /proc on Linux", () => {
  const listenerTable = tcpTable(
    "   1: malformed-address-without-port 00000000:0000 0A 0 0 0 0 0 999",
    tcpRow(`0100007F:${PORT_HEX}`, "01", "111"),
    tcpRow(`0100007F:${PORT_HEX}`, "0A", "222"),
    tcpRow("0100007F:4E24", "0A", "333"),
  );

  it("attributes the listening socket inode to every PID holding it when lsof is missing", async () => {
    usePlatform("linux");
    mocks.execFileAsync.mockRejectedValue(missingCommand("lsof"));
    stubProc({
      tables: { "/proc/net/tcp": listenerTable },
      entries: [
        directory("1"),
        directory("sys"),
        file("uptime"),
        directory("4242"),
        directory("5000"),
        directory("6000"),
      ],
      descriptors: {
        "/proc/4242/fd": ["0", "1", "7"],
        "/proc/5000/fd": ["3", "4"],
        "/proc/6000/fd": ["5"],
      },
      links: {
        "/proc/4242/fd/0": "/dev/null",
        "/proc/4242/fd/1": "pipe:[999]",
        "/proc/4242/fd/7": "socket:[222]",
        "/proc/5000/fd/4": "socket:[111]",
        "/proc/6000/fd/5": "socket:[222]",
      },
    });

    await expect(inspectListeningProcesses(PORT)).resolves.toEqual({
      status: "found",
      pids: [4_242, 6_000],
    });
    await expect(inspectPortOwnership(PORT, 6_000)).resolves.toEqual({
      status: "owned",
      pids: [4_242, 6_000],
    });
    expect(mocks.readFile).toHaveBeenCalledWith("/proc/net/tcp", "utf8");
    expect(mocks.readFile).toHaveBeenCalledWith("/proc/net/tcp6", "utf8");
    expect(mocks.readdir).not.toHaveBeenCalledWith("/proc/sys/fd");
    expect(mocks.readdir).not.toHaveBeenCalledWith("/proc/uptime/fd");
  });

  it("falls back to the IPv6 socket table when the IPv4 table is unavailable", async () => {
    usePlatform("linux");
    mocks.execFileAsync.mockRejectedValue(missingCommand("lsof"));
    stubProc({
      tables: {
        "/proc/net/tcp6": tcpTable(
          tcpRow(`00000000000000000000000000000000:${PORT_HEX}`, "0A", "444"),
        ),
      },
      entries: [directory("7000")],
      descriptors: { "/proc/7000/fd": ["9"] },
      links: { "/proc/7000/fd/9": "socket:[444]" },
    });

    await expect(inspectListeningProcesses(PORT)).resolves.toEqual({
      status: "found",
      pids: [7_000],
    });
  });

  it.each([
    [
      "lsof is missing",
      missingCommand("lsof"),
      "The lsof command is required to verify tunnel ownership on this platform.",
    ],
    [
      "lsof reports no listener",
      commandError("Command failed: lsof", { code: 1 }),
      "The listener owner could not be verified.",
    ],
  ])(
    "reports an unverified owner when a /proc listener cannot be attributed and %s",
    async (_name, lsofError, reason) => {
      usePlatform("linux");
      mocks.execFileAsync.mockRejectedValue(lsofError);
      stubProc({
        tables: { "/proc/net/tcp": listenerTable },
        entries: [directory("4242")],
      });

      await expect(inspectPortOwnership(PORT, 4_242)).resolves.toEqual({
        status: "unverified",
        reason,
      });
      expect(mocks.readdir).toHaveBeenCalledWith("/proc/4242/fd");
    },
  );

  it("reports unavailable socket tables when neither lsof nor /proc can be read", async () => {
    usePlatform("linux");
    mocks.execFileAsync.mockRejectedValue(missingCommand("lsof"));
    stubProc({ tables: {} });

    await expect(inspectListeningProcesses(PORT)).resolves.toEqual({
      status: "unverified",
      reason: "The /proc socket tables are unavailable.",
    });
    expect(mocks.readdir).not.toHaveBeenCalled();
  });

  it("reports an unverified owner when the /proc process list cannot be read", async () => {
    usePlatform("linux");
    mocks.execFileAsync.mockRejectedValue(missingCommand("lsof"));
    stubProc({ tables: { "/proc/net/tcp": listenerTable } });
    mocks.readdir.mockRejectedValue(fsError("EACCES", "/proc"));

    await expect(inspectListeningProcesses(PORT)).resolves.toEqual({
      status: "unverified",
      reason: "A listener exists, but its owner could not be inspected through /proc.",
    });
  });

  it.each([
    ["after listing processes", false],
    ["while listing processes fails", true],
  ])("stops the /proc scan with ABORTED when the caller aborts %s", async (_name, rejects) => {
    usePlatform("linux");
    mocks.execFileAsync.mockRejectedValue(missingCommand("lsof"));
    stubProc({ tables: { "/proc/net/tcp": listenerTable } });
    const controller = new AbortController();
    mocks.readdir.mockImplementation(async (): Promise<readonly unknown[]> => {
      controller.abort();
      if (rejects) {
        throw fsError("EACCES", "/proc");
      }
      return [directory("4242")];
    });

    await expect(inspectListeningProcesses(PORT, controller.signal)).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(mocks.readdir).not.toHaveBeenCalledWith("/proc/4242/fd");
  });
});
