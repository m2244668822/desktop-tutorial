import test from "node:test";
import assert from "node:assert/strict";
import { pickWindowsExecutable, windowsBatchProbeArgs } from "../src/workspace.js";

test("Windows executable lookup skips extensionless npm shims", () => {
  const output = [
    "C:\\npm\\codex",
    "C:\\npm\\codex.cmd",
    "C:\\app\\codex.exe",
  ].join("\r\n");
  assert.equal(pickWindowsExecutable(output), "C:\\app\\codex.exe");
});

test("Windows executable lookup has deterministic fallback and handles empty output", () => {
  assert.equal(pickWindowsExecutable("C:\\npm\\codex\r\nC:\\npm\\codex.cmd"), "C:\\npm\\codex.cmd");
  assert.equal(pickWindowsExecutable(" \r\n"), "");
  assert.equal(pickWindowsExecutable("C:\\first\\tool.exe\r\nC:\\second\\tool.exe"), "C:\\first\\tool.exe");
});

test("batch probes quote paths and reject shell expansion", () => {
  assert.deepEqual(windowsBatchProbeArgs("C:\\Program Files\\npm\\codex.cmd", ["login", "status"]),
    ["/d", "/s", "/c", '""C:\\Program Files\\npm\\codex.cmd" login status"']);
  assert.equal(windowsBatchProbeArgs("C:\\%PATH%\\codex.cmd", ["status"]), null);
  assert.equal(windowsBatchProbeArgs("C:\\npm\\codex.cmd", ["status & whoami"]), null);
});
