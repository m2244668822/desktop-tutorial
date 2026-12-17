#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VaultWorkspace } from "../../vault_workspace_mcp/src/workspace.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vaultRoot = path.resolve(
  process.env.VAULT_WORKSPACE_ROOT || path.join(__dirname, "..", "..", "..", "..", "..")
);

async function probeOperatorOllama(baseUrl = process.env.ANGEL_OLLAMA_BASE || "http://127.0.0.1:11435") {
  const normalized = String(baseUrl).replace(/\/$/, "");
  try {
    const response = await fetch(`${normalized}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return { reachable: false, base: normalized, status: response.status, models: [] };
    const data = await response.json();
    const models = Array.isArray(data?.models) ? data.models.map((m) => m.name).filter(Boolean) : [];
    return { reachable: true, base: normalized, status: response.status, models };
  } catch (error) {
    return { reachable: false, base: normalized, status: 0, models: [], error: String(error?.message || error) };
  }
}

function git(args) {
  const r = spawnSync("git", args, { cwd: vaultRoot, encoding: "utf8", timeout: 10000 });
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout: String(r.stdout || "").trim().slice(0, 3000),
    stderr: String(r.stderr || "").trim().slice(0, 1000),
  };
}

const ws = new VaultWorkspace({
  workspaceRoot: vaultRoot,
  auditDir: path.join(vaultRoot, "runtime", ".mcp-audit"),
  trashDir: path.join(vaultRoot, "runtime", ".mcp-trash"),
  autoApprove: false,
});
const capabilities = ws.runtimeCapabilities();
const queueDir = path.join(vaultRoot, "智能體", "tasks");
const eventDir = path.join(vaultRoot, "智能體", "conversation-events");
const queued = fs.existsSync(queueDir)
  ? fs.readdirSync(queueDir).filter((name) => name.toLowerCase().endsWith(".md")).length
  : 0;

const localModel = await probeOperatorOllama();

const result = {
  ok: true,
  checked_at: new Date().toISOString(),
  vault_root: vaultRoot,
  platform: capabilities.platform,
  host_identity: {
    computer_name: process.env.COMPUTERNAME || "",
    operator_root_exists: fs.existsSync("D:\\m2244668822"),
    runner_root_exists: fs.existsSync("D:\\m2244668822\\actions-runner") || fs.existsSync("C:\\actions-runner"),
  },
  local_model: localModel,
  git: {
    status: git(["status", "--short"]),
    head: git(["rev-parse", "HEAD"]),
    branch: git(["branch", "--show-current"]),
    remote: git(["remote", "get-url", "origin"]),
  },
  runtime: capabilities,
  queue: {
    path: queueDir,
    exists: fs.existsSync(queueDir),
    task_files: queued,
  },
  conversation_events: {
    path: eventDir,
    exists: fs.existsSync(eventDir),
  },
  blockers: [],
};

if (capabilities.platform !== "win32") result.blockers.push("not_windows");
if (!capabilities.commands.node) result.blockers.push("node_unavailable");
if (!capabilities.executors.workspace_mcp) result.blockers.push("workspace_mcp_unavailable");
if (
  !capabilities.executor_readiness.codex?.headless_ready &&
  !capabilities.executor_readiness.antigravity?.headless_ready &&
  !capabilities.executor_readiness.cursor?.headless_ready
) {
  result.blockers.push("no_headless_agentic_executor_ready");
}

process.stdout.write(JSON.stringify(result, null, 2) + "\n");
