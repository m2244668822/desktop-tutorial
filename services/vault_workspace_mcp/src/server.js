#!/usr/bin/env node
/**
 * Minimal MCP stdio server for vault-scoped workspace tools.
 * Transport: MCP stdio using newline-delimited JSON-RPC by default.
 * Legacy Content-Length output remains opt-in via MCP_FRAMING=content-length.
 */

import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { VaultWorkspace, TOOL_DEFS, dispatch } from "./workspace.js";
import { checkedWorkspacePath } from "./path_containment.js";

const HOST_TOOL_NAME_BY_INTERNAL = Object.freeze({
  "workspace.list": "workspace_list",
  "workspace.search": "workspace_search",
  "workspace.read": "workspace_read",
  "workspace.propose_patch": "workspace_propose_patch",
  "workspace.propose_operation": "workspace_propose_operation",
  "runtime.capabilities": "runtime_capabilities",
  "runtime.run_test": "runtime_run_test",
  "trevor.web_search": "trevor_web_search",
  "workspace.create": "workspace_create",
  "workspace.patch": "workspace_patch",
  "workspace.move": "workspace_move",
  "workspace.trash": "workspace_trash",
});

const INTERNAL_TOOL_NAME_BY_HOST = Object.freeze(
  Object.fromEntries(
    Object.entries(HOST_TOOL_NAME_BY_INTERNAL).map(([internal, host]) => [host, internal]),
  ),
);

function hostToolDefs() {
  return TOOL_DEFS.map((tool) => {
    const hostTool = {
      ...tool,
      name: HOST_TOOL_NAME_BY_INTERNAL[tool.name] || tool.name.replace(/[^a-z0-9_-]/gi, "_"),
    };
    if (rtsEvidence && tool.name === "runtime.run_test") {
      hostTool.description = "Run only the fixed Node test suite in the assigned RTS fixture.";
      hostTool.inputSchema = {
        type: "object",
        properties: {
          runner: { type: "string", enum: ["node_test"] },
          target: { type: "string", enum: ["tests"] },
        },
        required: ["runner", "target"],
        additionalProperties: false,
      };
    }
    return hostTool;
  });
}

function rtsDenialReason(name, args) {
  if (!rtsTools.has(name)) return "tool_not_allowed";
  if (name === "workspace.read" && args.path !== "tests/fixture.test.js") return "workspace_read_path";
  if (name === "workspace.list" && args.dir && args.dir !== ".") return "workspace_list_dir";
  if (name === "runtime.run_test") {
    if (args.runner !== "node_test") return "runtime_test_runner";
    if (args.target !== "tests") return "runtime_test_target";
    if (Object.hasOwn(args, "projectDir")) return "runtime_test_project_dir";
    if (Object.keys(args).some((key) => !["runner", "target"].includes(key))) return "runtime_test_extra_argument";
  }
  return null;
}

function internalToolName(name) {
  return INTERNAL_TOOL_NAME_BY_HOST[name] || name;
}

// The host must explicitly bind this process to its authorized workspace.
// Inferring a root from the server checkout can bind a different worktree.
const workspaceRoot = process.env.VAULT_WORKSPACE_ROOT;
if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
  throw new Error("vault_workspace_root_required_absolute");
}
const auditDir =
  process.env.MCP_AUDIT_DIR ||
  path.join(workspaceRoot, "runtime", ".mcp-audit");
const trashDir =
  process.env.MCP_TRASH_DIR ||
  path.join(workspaceRoot, "runtime", ".mcp-trash");
if (process.env.MCP_AUTO_APPROVE && process.env.MCP_AUTO_APPROVE !== "0") {
  throw new Error("mcp_auto_approve_forbidden");
}
const autoApprove = false;
const rtsEvidence = process.env.RTS01_MCP_EVIDENCE
  ? checkedWorkspacePath(workspaceRoot, process.env.RTS01_MCP_EVIDENCE, { allowMissing: true })
  : undefined;
const rtsTools = new Set(["workspace.list", "workspace.read", "runtime.capabilities", "runtime.run_test"]);

function recordRts(method, outcome = "ok") {
  if (rtsEvidence) {
    fs.appendFileSync(rtsEvidence, JSON.stringify({ method, outcome, root: path.resolve(workspaceRoot) }) + "\n");
  }
}

const ws = new VaultWorkspace({
  workspaceRoot,
  auditDir,
  trashDir,
  autoApprove,
  isolateState: true,
});

// Host labels are declared by the launcher. They are not authentication.
const declaredHost = process.env.MCP_HOST_ID || "unknown";
const isDiagnosticHost = /^launcher-e2e-[0-9]+$/.test(declaredHost);
const hostId = ["codex", "cursor", "vscode", "windsurf"].includes(declaredHost) || isDiagnosticHost
  ? declaredHost : "unknown";

function runtimeProvenance() {
  const unknown = { commit: null, worktree: "unknown", account: null };
  try {
    unknown.account = os.userInfo().username || null;
  } catch { /* Account identity is unavailable. */ }
  try {
    const root = fs.realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
    env.GIT_OPTIONAL_LOCKS = "0";
    const git = args => spawnSync("git", args, { cwd: root, env, encoding: "utf8", timeout: 5000, shell: false });
    const top = git(["rev-parse", "--show-toplevel"]);
    if (top.status !== 0 || fs.realpathSync(top.stdout.trim()) !== root) return unknown;
    const head = git(["rev-parse", "--verify", "HEAD"]);
    const status = git(["status", "--porcelain=v1", "--untracked-files=normal"]);
    if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim()) || status.status !== 0) return unknown;
    return { commit: head.stdout.trim(), worktree: status.stdout.trim() ? "dirty" : "clean", account: unknown.account };
  } catch {
    return unknown;
  }
}

const provenance = runtimeProvenance();

function protocolAudit(method, outcome, tool) {
  ws.audit({
    kind: "mcp_protocol",
    host_id: hostId,
    host_identity_source: isDiagnosticHost ? "diagnostic_only" : hostId === "unknown" ? "unknown" : "launcher_declared",
    workspace_root: ws.root,
    process_id: process.pid,
    runtime_provenance: provenance,
    protocol_method: method,
    outcome,
    ...(tool ? { tool } : {}),
  });
}

function send(msg) {
  const body = JSON.stringify(msg);
  // MCP stdio clients expect one JSON-RPC message per line.
  // Keep legacy Content-Length framing only when explicitly requested.
  const framing = String(process.env.MCP_FRAMING || "newline").toLowerCase();
  const useCL =
    framing === "content-length" ||
    framing === "content_length" ||
    framing === "cl";
  if (useCL) {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  } else {
    process.stdout.write(body + "\n");
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    recordRts(method);
    protocolAudit(method, "success");
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "vault-workspace-mcp", version: "0.1.0" },
      },
    };
  }
  if (method === "notifications/initialized" || method === "initialized") {
    return null;
  }
  if (method === "tools/list") {
    recordRts(method);
    protocolAudit(method, "success");
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: hostToolDefs().filter(tool => !rtsEvidence || rtsTools.has(internalToolName(tool.name))) },
    };
  }
  if (method === "tools/call") {
    const requestedName = params?.name;
    const name = internalToolName(requestedName);
    const evidenceName = rtsTools.has(name) ? name : "other_tool";
    const args = params?.arguments || {};
    try {
      recordRts(evidenceName, "attempt");
      protocolAudit(method, "attempt", evidenceName);
      const denialReason = rtsEvidence ? rtsDenialReason(name, args) : null;
      if (denialReason) {
        throw Object.assign(new Error("Tool or arguments outside the RTS fixture profile"), {
          code: "rts01_tool_denied",
          reason: denialReason,
        });
      }
      const result = await dispatch(ws, name, rtsEvidence && name === "runtime.run_test"
        ? { runner: "node_test", target: "tests", timeoutSec: 60 }
        : args);
      recordRts(evidenceName, name !== "runtime.run_test" || (result.ok && result.exit_code === 0) ? "ok" : "test_failed");
      protocolAudit(method, name !== "runtime.run_test" || (result.ok && result.exit_code === 0) ? "success" : "test_failed", evidenceName);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        },
      };
    } catch (err) {
      recordRts(evidenceName, err.code === "rts01_tool_denied" ? `denied:${err.reason || "policy"}` : "dispatch_error");
      try { protocolAudit(method, "failure", evidenceName); } catch { /* audit unavailable */ }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: err.code || "error",
                message: err.message,
                level: err.level,
              }),
            },
          ],
        },
      };
    }
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

let buffer = Buffer.alloc(0);
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_HEADER_BYTES = 8192;

async function onMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const validRequest = value => value !== null && typeof value === "object" && !Array.isArray(value) &&
    value.jsonrpc === "2.0" && typeof value.method === "string" &&
    (!Object.hasOwn(value, "id") || value.id === null || typeof value.id === "string" ||
      (typeof value.id === "number" && Number.isFinite(value.id)));
  const invalidRequest = () => ({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
  // Notifications have no response. Never dispatch a tool call without an ID.
  const respond = async value => {
    if (!validRequest(value)) return invalidRequest();
    if (!Object.hasOwn(value, "id")) return null;
    try {
      return await handle(value);
    } catch {
      return { jsonrpc: "2.0", id: value.id, error: { code: -32603, message: "Internal error" } };
    }
  };
  if (Array.isArray(msg)) {
    if (!msg.length) {
      send(invalidRequest());
      return;
    }
    const responses = [];
    for (const m of msg) {
      const res = await respond(m);
      if (res) responses.push(res);
    }
    if (responses.length) send(responses);
    return;
  }
  const res = await respond(msg);
  if (res) send(res);
}

function framingError() {
  process.stderr.write("[vault-workspace-mcp] invalid_or_oversized_frame\n");
  process.exitCode = 1;
  process.stdin.destroy();
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length) {
    // Detect framing only at the start. JSON strings may contain this header.
    if (buffer[0] === 0x43 || buffer[0] === 0x63) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        if (buffer.length > MAX_HEADER_BYTES) framingError();
        return;
      }
      if (headerEnd > MAX_HEADER_BYTES) return framingError();
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const lengths = [...header.matchAll(/^Content-Length:\s*(\d+)\s*$/gim)];
      if (lengths.length !== 1) return framingError();
      const length = Number(lengths[0][1]);
      if (!Number.isSafeInteger(length) || length < 1 || length > MAX_MESSAGE_BYTES) return framingError();
      const start = headerEnd + 4;
      if (buffer.length < start + length) return;
      const body = buffer.subarray(start, start + length).toString("utf8");
      buffer = buffer.subarray(start + length);
      queueMicrotask(() => onMessage(body));
    } else {
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        if (buffer.length > MAX_MESSAGE_BYTES) framingError();
        return;
      }
      if (newline > MAX_MESSAGE_BYTES) return framingError();
      // Decode only a complete frame, preserving split UTF-8 sequences.
      const line = buffer.subarray(0, newline).toString("utf8");
      buffer = buffer.subarray(newline + 1);
      if (line.trim()) queueMicrotask(() => onMessage(line));
    }
  }
});


process.stderr.write(
  `[vault-workspace-mcp] root=${workspaceRoot} autoApprove=${autoApprove}\n`
);
