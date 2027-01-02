import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VaultWorkspace } from "../src/workspace.js";

test("python_script imports the validated project root and propagates failures", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "python-script-root-"));
  try {
    fs.mkdirSync(path.join(root, "tests"));
    fs.writeFileSync(path.join(root, "sample_module.py"), "VALUE = 42\n");
    fs.writeFileSync(path.join(root, "tests", "check.py"),
      "from sample_module import VALUE\nassert VALUE == 42\n");
    fs.writeFileSync(path.join(root, "tests", "fail.py"), "raise SystemExit(7)\n");
    const workspace = new VaultWorkspace({ workspaceRoot: root,
      auditDir: path.join(root, "audit"), trashDir: path.join(root, "trash") });
    const passed = workspace.runTest({ runner: "python_script", target: "tests/check.py", timeoutSec: 20 });
    assert.equal(passed.exit_code, 0, passed.stderr);
    assert.equal(passed.ok, true);
    const failed = workspace.runTest({ runner: "python_script", target: "tests/fail.py", timeoutSec: 20 });
    assert.equal(failed.exit_code, 7);
    assert.equal(failed.ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
