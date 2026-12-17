import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VaultWorkspace, pickWindowsExecutable } from "../../vault_workspace_mcp/src/workspace.js";

test("L1 pickWindowsExecutable prefers native executables and .cmd/.bat/.ps1 over extensionless POSIX shims", () => {
  const npmOutput = [
    "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex",
    "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd",
  ].join("\r\n");
  assert.equal(
    pickWindowsExecutable(npmOutput),
    "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd"
  );

  const mixedOutput = [
    "C:\\tools\\bin\\agent",
    "C:\\tools\\bin\\agent.ps1",
    "C:\\tools\\bin\\agent.exe",
  ].join("\n");
  assert.equal(pickWindowsExecutable(mixedOutput), "C:\\tools\\bin\\agent.exe");
  assert.equal(pickWindowsExecutable(""), "");
});

test("L1 runtimeCapabilities returns structured host readiness and never throws on empty workspace", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "l1-cap-"));
  try {
    const ws = new VaultWorkspace({
      workspaceRoot: tmp,
      auditDir: path.join(tmp, ".audit"),
      trashDir: path.join(tmp, ".trash"),
    });
    const caps = ws.runtimeCapabilities();
    assert.equal(caps.workspace_root, tmp);
    assert.equal(typeof caps.executors.codex_cli, "boolean");
    assert.equal(typeof caps.executor_readiness.codex.headless_ready, "boolean");
    assert.equal(caps.executor_readiness.vscode.headless_ready, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
