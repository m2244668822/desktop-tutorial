import fs from "node:fs";
import path from "node:path";

/**
 * Permission levels aligned with ChatGPT Web MCP 本機檔案執行流程 §4.
 * Deny-by-default for secrets and paths outside workspace_root.
 */

const DENY_NAME_RE =
  /(^|\/|\\)\.env(\.|$)|(^\.|\/|\\)\.ssh(\/|\\|$)|password|keychain|credentials\.json|\.pem$|\.key$/i;

export function riskForTool(toolName) {
  switch (toolName) {
    case "workspace.list":
    case "workspace.search":
    case "workspace.read":
    case "workspace.propose_patch":
    case "runtime.capabilities":
      return "L0";
    case "workspace.create":
    case "trevor.web_search":
    case "runtime.run_test":
      return "L1";
    case "workspace.patch":
    case "workspace.move":
      return "L2";
    case "workspace.trash":
      return "L3";
    default:
      return "L4";
  }
}

export function needsApproval(level) {
  return level === "L2" || level === "L3" || level === "L4";
}

export function assertAllowedPath(workspaceRoot, targetPath) {
  const root = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const resolved = targetPath.replace(/\\/g, "/");
  if (!resolved.startsWith(root + "/") && resolved !== root) {
    const err = new Error("path_outside_workspace");
    err.code = "path_outside_workspace";
    throw err;
  }
  if (DENY_NAME_RE.test(resolved)) {
    const err = new Error("path_denied_by_policy");
    err.code = "path_denied_by_policy";
    throw err;
  }
}

// Reject links (including Windows junctions) in every existing component.
// Check the nearest existing ancestor for paths that will be created.
export function assertPhysicalPath(workspaceRoot, targetPath) {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(targetPath);
  assertAllowedPath(root, target);
  const realRoot = fs.realpathSync(root);
  const relative = path.relative(root, target);
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err.code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      const err = new Error("path_link_denied");
      err.code = "path_link_denied";
      throw err;
    }
    const real = fs.realpathSync(current);
    const rel = path.relative(realRoot, real);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      const err = new Error("path_outside_workspace");
      err.code = "path_outside_workspace";
      throw err;
    }
    assertAllowedPath(realRoot, real);
  }
}

export function assertApproval(level, approval) {
  if (!needsApproval(level)) return;
  if (!approval || approval.approved !== true) {
    const err = new Error("approval_required");
    err.code = "approval_required";
    err.level = level;
    throw err;
  }
  if (!approval.action_id || !approval.diff_hash) {
    const err = new Error("approval_incomplete");
    err.code = "approval_incomplete";
    throw err;
  }
  if (approval.expires_at && Date.parse(approval.expires_at) < Date.now()) {
    const err = new Error("approval_expired");
    err.code = "approval_expired";
    throw err;
  }
}
