import { hasControlCharacter } from "../input-validation.js";
import { CfDebuggerError } from "../types.js";

export const DEFAULT_CF_PROCESS = "web";
export const DEFAULT_CF_INSTANCE = 0;
export const DEFAULT_NODE_INSPECTOR_PORT = 9229;

const MAX_MARKER_BYTES = 65_536;
const PID_LIST_PATTERN = /^\d+(?:,\d+)*$/;
const PID_PATTERN = /^\d+$/;

export interface NodeTargetSelectors {
  readonly process?: string;
  readonly instance?: number;
  readonly nodePid?: number;
}

export interface ResolvedNodeTarget {
  readonly process: string;
  readonly instance: number;
  readonly nodePid?: number;
}

export interface NodeProcessSelection {
  readonly remoteNodePid: number;
}

function validateProcessName(processName: string): void {
  if (processName.length === 0 || processName.startsWith("-") || hasControlCharacter(processName)) {
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      "process must be non-empty, must not start with a hyphen, and must contain no control characters.",
    );
  }
}

function validateInstance(instance: number): void {
  if (!Number.isSafeInteger(instance) || instance < 0) {
    throw new CfDebuggerError("UNSAFE_INPUT", "instance must be a non-negative safe integer.");
  }
}

function validateNodePid(nodePid: number | undefined): void {
  if (nodePid !== undefined && (!Number.isSafeInteger(nodePid) || nodePid <= 0)) {
    throw new CfDebuggerError("UNSAFE_INPUT", "nodePid must be a positive safe integer.");
  }
}

function validateRemotePort(remotePort: number): void {
  if (!Number.isSafeInteger(remotePort) || remotePort < 1 || remotePort > 65_535) {
    throw new CfDebuggerError("UNSAFE_INPUT", "remotePort must be an integer between 1 and 65535.");
  }
}

export function resolveNodeTarget(input: NodeTargetSelectors): ResolvedNodeTarget {
  const processName = (input.process ?? DEFAULT_CF_PROCESS).trim();
  const instance = input.instance ?? DEFAULT_CF_INSTANCE;
  validateProcessName(processName);
  validateInstance(instance);
  validateNodePid(input.nodePid);
  return input.nodePid === undefined
    ? { process: processName, instance }
    : { process: processName, instance, nodePid: input.nodePid };
}

function procPortHex(port: number): string {
  return port.toString(16).toUpperCase().padStart(4, "0");
}

export function buildNodeInspectorCommand(
  nodePid?: number,
  remotePort = DEFAULT_NODE_INSPECTOR_PORT,
): string {
  validateNodePid(nodePid);
  validateRemotePort(remotePort);
  return NODE_INSPECTOR_SCRIPT
    .replace("__REQUESTED_NODE_PID__", nodePid?.toString() ?? "")
    .replaceAll("__INSPECTOR_PORT_HEX__", procPortHex(remotePort))
    .replaceAll("__DEFAULT_INSPECTOR_PORT_HEX__", procPortHex(DEFAULT_NODE_INSPECTOR_PORT));
}

export function parseNodeInspectorMarkers(
  stdout: string,
  remotePort = DEFAULT_NODE_INSPECTOR_PORT,
): NodeProcessSelection {
  validateRemotePort(remotePort);
  if (Buffer.byteLength(stdout, "utf8") > MAX_MARKER_BYTES) {
    throw new CfDebuggerError("INSPECTOR_OUTPUT_TOO_LARGE", "Inspector startup output exceeded 65536 bytes.");
  }
  const markers = parseMarkers(stdout);
  throwForFailureMarker(markers, remotePort);
  const remoteNodePid = readMarkerPid(markers, "saptools-inspector-node-pid");
  const ownerPid = readMarkerPid(markers, "saptools-inspector-owner-pid");
  if (!markers.has("saptools-inspector-ready") || remoteNodePid === undefined || ownerPid !== remoteNodePid) {
    throw new CfDebuggerError("INSPECTOR_NOT_READY", "Remote Node inspector did not report a verified owner.");
  }
  return { remoteNodePid };
}

function parseMarkers(stdout: string): ReadonlyMap<string, string> {
  const markers = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("saptools-inspector-")) {
      continue;
    }
    const separator = line.indexOf("=");
    markers.set(separator < 0 ? line : line.slice(0, separator), separator < 0 ? "" : line.slice(separator + 1));
  }
  return markers;
}

function throwForFailureMarker(markers: ReadonlyMap<string, string>, remotePort: number): void {
  if (markers.has("saptools-inspector-node-not-found")) {
    throw new CfDebuggerError("NODE_PROCESS_NOT_FOUND", "No Node.js process was found in the selected CF instance.");
  }
  const ambiguous = markers.get("saptools-inspector-node-ambiguous");
  if (ambiguous !== undefined) {
    const candidates = PID_LIST_PATTERN.test(ambiguous) ? ambiguous.split(",").join(", ") : "unknown";
    throw new CfDebuggerError("NODE_PROCESS_AMBIGUOUS", `Multiple Node.js processes were found: ${candidates}. Pass nodePid explicitly.`);
  }
  const invalid = markers.get("saptools-inspector-node-invalid");
  if (invalid !== undefined) {
    throw new CfDebuggerError("NODE_PID_INVALID", `Remote PID ${safePidText(invalid)} is not a Node.js process.`);
  }
  throwForRuntimeFailure(markers, remotePort);
}

function throwForRuntimeFailure(markers: ReadonlyMap<string, string>, remotePort: number): void {
  const mismatch = markers.get("saptools-inspector-owner-mismatch");
  if (mismatch !== undefined) {
    const [selected = "unknown", owner = "unknown"] = mismatch.split(":", 2).map(safePidText);
    throw new CfDebuggerError(
      "INSPECTOR_OWNER_MISMATCH",
      `Selected Node PID ${selected}, but inspector port ${remotePort.toString()} is owned by PID ${owner}.`,
    );
  }
  const signalFailed = markers.get("saptools-inspector-signal-failed");
  if (signalFailed !== undefined) {
    throw new CfDebuggerError("USR1_SIGNAL_FAILED", `Failed to signal remote Node PID ${safePidText(signalFailed)}.`);
  }
  if (markers.has("saptools-inspector-not-ready")) {
    throw new CfDebuggerError("INSPECTOR_NOT_READY", inspectorNotReadyMessage(markers, remotePort));
  }
}

function inspectorNotReadyMessage(markers: ReadonlyMap<string, string>, remotePort: number): string {
  const port = remotePort.toString();
  const message = `Remote Node inspector did not become ready on port ${port}.`;
  const selectedPid = readMarkerPid(markers, "saptools-inspector-not-ready");
  const defaultPortOwner = readMarkerPid(markers, "saptools-inspector-default-port-owner");
  if (
    remotePort === DEFAULT_NODE_INSPECTOR_PORT ||
    selectedPid === undefined ||
    defaultPortOwner !== selectedPid
  ) {
    return message;
  }
  // SIGUSR1 opens the port from the app's own --inspect-port (default 9229), never --remote-port.
  return `${message} Node PID ${selectedPid.toString()} is listening on the default inspector port ` +
    `${DEFAULT_NODE_INSPECTOR_PORT.toString()} instead, and that inspector stays open until the ` +
    `instance restarts. Re-run without --remote-port, or start the app with --inspect-port=${port}.`;
}

function readMarkerPid(markers: ReadonlyMap<string, string>, name: string): number | undefined {
  const raw = markers.get(name);
  if (raw === undefined || !PID_PATTERN.test(raw)) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function safePidText(raw: string): string {
  return PID_PATTERN.test(raw) ? raw : "unknown";
}

const NODE_INSPECTOR_SCRIPT = [
  "requested_node_pid=__REQUESTED_NODE_PID__",
  "inspector_port_hex=__INSPECTOR_PORT_HEX__",
  "default_inspector_port_hex=__DEFAULT_INSPECTOR_PORT_HEX__",
  "is_node_pid() {",
  "  candidate_pid=\"$1\"",
  "  candidate_exe=\"$(readlink \"/proc/$candidate_pid/exe\" 2>/dev/null || true)\"",
  "  [ \"${candidate_exe##*/}\" = node ] || [ \"${candidate_exe##*/}\" = nodejs ]",
  "}",
  "find_listener_inode() {",
  "  listener_hex=\"$1\"",
  "  [ -n \"$listener_hex\" ] || return 0",
  "  awk -v ph=\":$listener_hex\" '$4 == \"0A\" && $2 ~ (ph \"$\") { print $10; exit }' /proc/net/tcp /proc/net/tcp6 2>/dev/null",
  "}",
  "find_inode_owner_fallback() {",
  "  socket_inode=\"$1\"",
  "  [ -n \"$socket_inode\" ] || return 0",
  "  for pid_dir in /proc/[0-9]*; do",
  "    [ -d \"$pid_dir/fd\" ] || continue",
  "    for fd_path in \"$pid_dir\"/fd/*; do",
  "      fd_target=\"$(readlink \"$fd_path\" 2>/dev/null || true)\"",
  "      if [ \"$fd_target\" = \"socket:[$socket_inode]\" ]; then",
  "        printf '%s' \"${pid_dir##*/}\"",
  "        return 0",
  "      fi",
  "    done",
  "  done",
  "}",
  "find_inode_owner() {",
  "  socket_inode=\"$1\"",
  "  [ -n \"$socket_inode\" ] || return 0",
  "  if [ \"$find_supports_lname\" = true ]; then",
  "    fd_path=\"$(find /proc/[0-9]*/fd -lname \"socket:\\[$socket_inode\\]\" -print -quit 2>/dev/null || true)\"",
  "    [ -n \"$fd_path\" ] || return 0",
  "    pid_path=\"${fd_path#/proc/}\"",
  "    printf '%s' \"${pid_path%%/*}\"",
  "    return 0",
  "  fi",
  "  find_inode_owner_fallback \"$socket_inode\"",
  "}",
  "pid_owns_inode() {",
  "  candidate_pid=\"$1\"",
  "  socket_inode=\"$2\"",
  "  [ -d \"/proc/$candidate_pid/fd\" ] || return 1",
  "  if [ \"$find_supports_lname\" = true ]; then",
  "    fd_path=\"$(find \"/proc/$candidate_pid/fd\" -lname \"socket:\\[$socket_inode\\]\" -print -quit 2>/dev/null || true)\"",
  "    [ -n \"$fd_path\" ]",
  "    return",
  "  fi",
  "  for fd_path in \"/proc/$candidate_pid/fd\"/*; do",
  "    fd_target=\"$(readlink \"$fd_path\" 2>/dev/null || true)\"",
  "    [ \"$fd_target\" = \"socket:[$socket_inode]\" ] && return 0",
  "  done",
  "  return 1",
  "}",
  "find_listener_pid() {",
  "  socket_inode=\"$(find_listener_inode \"$1\")\"",
  "  find_inode_owner \"$socket_inode\"",
  "}",
  "find_inspector_owner() {",
  "  find_listener_pid \"$inspector_port_hex\"",
  "}",
  "find_selected_inspector_owner() {",
  "  candidate_pid=\"$1\"",
  "  socket_inode=\"$(find_listener_inode \"$inspector_port_hex\")\"",
  "  [ -n \"$socket_inode\" ] || return 0",
  "  if pid_owns_inode \"$candidate_pid\" \"$socket_inode\"; then",
  "    printf '%s' \"$candidate_pid\"",
  "    return 0",
  "  fi",
  "  find_inode_owner \"$socket_inode\"",
  "}",
  "find_app_port_listener() {",
  "  [ -n \"${PORT:-}\" ] || return 0",
  "  app_port_hex=\"$(printf '%04X' \"$PORT\" 2>/dev/null || true)\"",
  "  find_listener_pid \"$app_port_hex\"",
  "}",
  "report_default_inspector_owner() {",
  "  [ \"$inspector_port_hex\" != \"$default_inspector_port_hex\" ] || return 0",
  "  default_inode=\"$(find_listener_inode \"$default_inspector_port_hex\")\"",
  "  [ -n \"$default_inode\" ] || return 0",
  "  if pid_owns_inode \"$selected_pid\" \"$default_inode\"; then",
  "    echo \"saptools-inspector-default-port-owner=$selected_pid\"",
  "  fi",
  "}",
  "find_supports_lname=false",
  "if find /proc/self/fd -lname __saptools_no_match__ -print -quit >/dev/null 2>&1; then",
  "  find_supports_lname=true",
  "fi",
  "owner_pid=\"$(find_inspector_owner)\"",
  "selected_pid=\"\"",
  "if [ -n \"$requested_node_pid\" ]; then",
  "  if ! is_node_pid \"$requested_node_pid\"; then",
  "    echo \"saptools-inspector-node-invalid=$requested_node_pid\"",
  "    exit 0",
  "  fi",
  "  selected_pid=\"$requested_node_pid\"",
  "elif [ -n \"$owner_pid\" ] && is_node_pid \"$owner_pid\"; then",
  "  selected_pid=\"$owner_pid\"",
  "else",
  "  candidate_pids=\"\"",
  "  candidate_count=0",
  "  for pid_dir in /proc/[0-9]*; do",
  "    candidate_pid=\"${pid_dir##*/}\"",
  "    is_node_pid \"$candidate_pid\" || continue",
  "    candidate_count=$((candidate_count + 1))",
  "    candidate_pids=\"${candidate_pids}${candidate_pids:+,}$candidate_pid\"",
  "    selected_pid=\"$candidate_pid\"",
  "  done",
  "  if [ \"$candidate_count\" -eq 0 ]; then echo saptools-inspector-node-not-found; exit 0; fi",
  "  if [ \"$candidate_count\" -ne 1 ]; then",
  "    app_port_pid=\"$(find_app_port_listener)\"",
  "    if [ -n \"$app_port_pid\" ] && is_node_pid \"$app_port_pid\"; then",
  "      selected_pid=\"$app_port_pid\"",
  "    else",
  "      echo \"saptools-inspector-node-ambiguous=$candidate_pids\"; exit 0",
  "    fi",
  "  fi",
  "fi",
  "if [ -n \"$owner_pid\" ]; then",
  "  if [ \"$owner_pid\" != \"$selected_pid\" ]; then echo \"saptools-inspector-owner-mismatch=$selected_pid:$owner_pid\"; exit 0; fi",
  "  echo \"saptools-inspector-node-pid=$selected_pid\"",
  "  echo \"saptools-inspector-owner-pid=$owner_pid\"",
  "  echo saptools-inspector-ready",
  "  exit 0",
  "fi",
  "if ! kill -USR1 \"$selected_pid\" 2>/dev/null; then echo \"saptools-inspector-signal-failed=$selected_pid\"; exit 0; fi",
  "attempt=0",
  "while [ \"$attempt\" -lt 20 ]; do",
  "  owner_pid=\"$(find_selected_inspector_owner \"$selected_pid\")\"",
  "  if [ -n \"$owner_pid\" ]; then",
  "    if [ \"$owner_pid\" != \"$selected_pid\" ]; then echo \"saptools-inspector-owner-mismatch=$selected_pid:$owner_pid\"; exit 0; fi",
  "    echo \"saptools-inspector-node-pid=$selected_pid\"",
  "    echo \"saptools-inspector-owner-pid=$owner_pid\"",
  "    echo saptools-inspector-ready",
  "    exit 0",
  "  fi",
  "  attempt=$((attempt + 1))",
  // CF Linux stacks accept fractional sleep; retain a one-second POSIX fallback.
  "  sleep 0.25 2>/dev/null || sleep 1",
  "done",
  "report_default_inspector_owner",
  "echo \"saptools-inspector-not-ready=$selected_pid\"",
].join("\n");
