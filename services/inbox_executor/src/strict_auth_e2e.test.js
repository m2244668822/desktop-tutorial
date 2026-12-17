import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { classifyRtsReport, hasRtsExecutionEvidence, inspectRtsAgentEvents } from "./rts_agent_evidence.js";

test("strict acceptance blocks an unverifiable run before writing a Claim", () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "rts01-auth-test-"));
  try {
    const task = path.join(fixture, "task.md");
    writeFileSync(task, [
      "---", "status: queued", "---", "# Strict auth fixture",
      "task_id rts01-auth-test", "status queued", "route agentic",
      "executor codex", "auth_mode chatgpt", "project automation-fixture",
      "Output implementation", "",
    ].join("\n"));
    const executor = fileURLToPath(new URL("./agentic_executor.js", import.meta.url));
    const result = spawnSync(process.execPath, [executor], {
      env: { ...process.env, VAULT_WORKSPACE_ROOT: fixture, INBOX_PATH: task, GITHUB_RUN_ID: "" },
      encoding: "utf8",
      timeout: 45000,
    });
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /RTS01_STRICT_AUTH_GATE_BLOCKED before_claim=true/);
    const saved = readFileSync(task, "utf8");
    assert.match(saved, /^status: blocked$/m);
    assert.match(saved, /strict_agentic_auth_gate_failed/);
    assert.doesNotMatch(saved, /^## Executor Claim/m);
  } finally {
    rmSync(fixture, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});

test("strict MCP records the fixture path and only permits the bounded test", () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "rts01-mcp-test-"));
  try {
    const root = path.join(fixture, "fixture");
    const evidence = path.join(root, "audit", "evidence.jsonl");
    mkdirSync(path.join(root, "tests"), { recursive: true });
    writeFileSync(path.join(root, "tests", "fixture.test.js"), "if (process.env.CI !== '1') process.exit(1);\n");
    const calls = [
      ["initialize", {}], ["tools/list", {}],
      ["tools/call", { name: "workspace_list", arguments: {} }],
      ["tools/call", { name: "workspace_read", arguments: { path: "tests/fixture.test.js" } }],
      ["tools/call", { name: "runtime_run_test", arguments: { runner: "node_test", target: "tests" } }],
      ["tools/call", { name: "runtime_run_test", arguments: { runner: "pytest", target: "tests" } }],
      ["tools/call", { name: "runtime_run_test", arguments: { runner: "node_test", target: "tests", projectDir: "." } }],
      ["tools/call", { name: "workspace_read", arguments: { path: "../other.md" } }],
    ];
    const input = calls.map(([method, params], id) => JSON.stringify({ jsonrpc: "2.0", id, method, params })).join("\n") + "\n";
    const server = fileURLToPath(new URL("../../vault_workspace_mcp/src/server.js", import.meta.url));
    const result = spawnSync(process.execPath, [server], {
      env: { ...process.env, VAULT_WORKSPACE_ROOT: root, RTS01_MCP_EVIDENCE: evidence,
        MCP_AUDIT_DIR: path.join(root, "audit"), MCP_TRASH_DIR: path.join(root, "trash"), MCP_FRAMING: "newline" },
      input, encoding: "utf8", timeout: 45000,
    });
    assert.equal(result.status, 0, result.stderr);
    const responses = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const testTool = responses.find(row => row.id === 1)?.result?.tools?.find(tool => tool.name === "runtime_run_test");
    assert.deepEqual(testTool?.inputSchema?.properties?.runner?.enum, ["node_test"]);
    assert.deepEqual(testTool?.inputSchema?.properties?.target?.enum, ["tests"]);
    assert.equal(testTool?.inputSchema?.properties?.projectDir, undefined);
    assert.equal(testTool?.inputSchema?.additionalProperties, false);
    assert.equal(responses.find(row => row.id === 5)?.result?.isError, true);
    assert.equal(responses.find(row => row.id === 6)?.result?.isError, true);
    assert.equal(responses.find(row => row.id === 7)?.result?.isError, true);
    const rows = readFileSync(evidence, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(rows.filter(row => row.outcome === "ok").map(row => row.method).sort(),
      ["initialize", "runtime.run_test", "tools/list", "workspace.list", "workspace.read"]);
    assert.ok(rows.some(row => row.method === "runtime.run_test" && row.outcome === "denied:runtime_test_runner"));
    assert.ok(rows.some(row => row.method === "runtime.run_test" && row.outcome === "denied:runtime_test_project_dir"));
    assert.ok(rows.every(row => row.root === root));
  } finally {
    rmSync(fixture, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});

test("root validation uses the final agent item and is independent from blocked status", () => {
  const event = item => JSON.stringify({ type: "item.completed", item });
  const root = "C:/runner/fixture";
  const output = [
    event({ type: "mcp_tool_call", server: "rts01-fixture", tool: "workspace_read", status: "failed",
      error: { message: "requires approval" } }),
    event({ type: "agent_message", text: JSON.stringify({ status: "blocked", workspace_root: "c:/RUNNER/fixture" }) }),
  ].join("\n");
  const evidence = inspectRtsAgentEvents(output, "");
  assert.equal(evidence.calls[0].error, "approval_or_trust");
  assert.deepEqual(classifyRtsReport(evidence.final, root, path.win32), { status: "blocked", root: "match" });
  assert.deepEqual(classifyRtsReport('{"status":"done","workspace_root":"."}', root, path.win32),
    { status: "done", root: "relative_root" });
  assert.deepEqual(classifyRtsReport('{"status":"done","workspace_root":"C:/different"}', root, path.win32),
    { status: "done", root: "mismatch" });
});

test("diagnostics classify quota, auth, unclassified turn failures, and missing-final stderr", () => {
  const quotaOut = JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit" } });
  const quotaEvidence = inspectRtsAgentEvents(quotaOut, "");
  assert.deepEqual(quotaEvidence.errors, ["quota_or_rate_limit"]);
  assert.deepEqual(quotaEvidence.error_sources, ["codex_event"]);
  assert.equal(quotaEvidence.stderr_class, "none");
  assert.deepEqual(quotaEvidence.event_types, ["turn.failed"]);
  assert.equal(quotaEvidence.stderr_non_empty, false);

  const authEvidence = inspectRtsAgentEvents("", "HTTP 401 Unauthorized");
  assert.deepEqual(authEvidence.errors, ["auth_required"]);
  assert.deepEqual(authEvidence.error_sources, ["stderr"]);
  assert.equal(authEvidence.stderr_class, "auth_required");
  assert.equal(authEvidence.stderr_non_empty, true);

  const opaqueTurnFail = JSON.stringify({ type: "turn.failed", error: { message: "stream aborted unexpectedly" } });
  const opaqueTurnEvidence = inspectRtsAgentEvents(opaqueTurnFail, "");
  assert.deepEqual(opaqueTurnEvidence.errors, ["other_error"]);

  const opaqueStderrMissingFinal = inspectRtsAgentEvents("", "unexpected transport termination");
  assert.deepEqual(opaqueStderrMissingFinal.errors, ["unclassified_stderr"]);
  assert.equal(opaqueStderrMissingFinal.stderr_non_empty, true);

  const benignStderrWithFinal = JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: '{"status":"done","workspace_root":"C:/runner/fixture"}' },
  });
  const okWithWarning = inspectRtsAgentEvents(benignStderrWithFinal, "note: telemetry skipped");
  assert.deepEqual(okWithWarning.errors, []);
  assert.equal(okWithWarning.stderr_non_empty, true);
  const ambiguousWarning = inspectRtsAgentEvents(benignStderrWithFinal, "warning: error counter unavailable");
  assert.deepEqual(ambiguousWarning.errors, ["other_error"]);
  assert.deepEqual(ambiguousWarning.error_sources, ["stderr"]);
  assert.equal(ambiguousWarning.stderr_class, "other_error");
  const methods = ["initialize", "runtime.run_test"];
  const observed = new Set(methods);
  const report = { status: "done", root: "match" };
  assert.equal(hasRtsExecutionEvidence({ errors: [] }, report, observed, methods), true);
  assert.equal(hasRtsExecutionEvidence(ambiguousWarning, report, observed, methods), false);
  assert.equal(hasRtsExecutionEvidence(quotaEvidence, report, observed, methods), false);
  assert.equal(hasRtsExecutionEvidence({ errors: [] }, report, new Set(), methods), false);
  assert.equal(hasRtsExecutionEvidence({ errors: [] }, { ...report, root: "mismatch" }, observed, methods), false);
});
