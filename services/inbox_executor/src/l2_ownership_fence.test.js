import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  archiveStaleResult,
  currentTaskId,
  hasCurrentTaskContract,
  setStatus,
} from "./inbox.js";
import { buildTerminalResult, createOperationId, operationResultFields } from "./operation.js";
import { routeInboxTask } from "./executor_router.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readyCapabilities() {
  return {
    executors: { codex_cli: true, cursor_agent_cli: false, workspace_mcp: true },
    executor_readiness: {
      codex: { installed: true, authenticated: true, headless_ready: true },
      cursor: { installed: false, authenticated: false, headless_ready: false },
    },
  };
}

test("L2 ownership fence: operation IDs are unique and bound to terminal Results", () => {
  const op1 = createOperationId();
  const op2 = createOperationId();
  assert.notEqual(op1, op2);
  assert.match(op1, /^[A-Za-z0-9._-]+$/);

  const fields = operationResultFields({ operationId: op1, taskId: "task-fence-1" });
  assert.ok(fields.some((line) => line.includes(op1)));
  assert.ok(fields.some((line) => line.includes("task-fence-1")));

  const terminal = buildTerminalResult({
    operationId: op1,
    taskId: "task-fence-1",
    status: "blocked",
    identityMarkdown: "- executor_id: `codex`",
    details: ["- code: ownership_fence_rejected"],
  });
  assert.match(terminal, /結果：blocked/);
  assert.match(terminal, /ownership_fence_rejected/);
  assert.match(terminal, new RegExp(op1));
});

test("L2 ownership fence: active contract detection rejects stale queued inbox without current contract", () => {
  const stale = "---\nstatus: queued\n---\n# Old Inbox\n\n## Result\n- task_id: old-1\n";
  assert.equal(hasCurrentTaskContract(stale), false);
  assert.equal(currentTaskId(stale), "");

  const active = [
    "---",
    "status: queued",
    "---",
    "# Active Inbox",
    "",
    "## 現在這一份契約",
    "",
    "task_id       fence-task-001",
    "status        queued",
    "route         agentic",
    "executor      codex",
    "Output        implementation",
    "",
    "## Result（Cursor 回寫）",
    "- task_id：`old-task`",
  ].join("\n");
  assert.equal(hasCurrentTaskContract(active), true);
  assert.equal(currentTaskId(active), "fence-task-001");

  const archived = archiveStaleResult(active);
  assert.match(archived, /## History（archived Result）/);
  assert.doesNotMatch(archived, /^## Result（Cursor 回寫）/m);
  const blocked = setStatus(active, "blocked");
  assert.match(blocked, /^status: blocked$/m);
});

test("L2 ownership fence: router blocks mismatched executor ownership across routes", () => {
  const caps = readyCapabilities();
  const trainingWithCodex = [
    "task_id       train-mismatch",
    "route         training",
    "executor      codex",
    "training_profile moe-taxonomy-305-v1",
    `headless_contract_sha256 ${"a".repeat(64)}`,
  ].join("\n");
  const trainingDecision = routeInboxTask(trainingWithCodex, caps, {});
  assert.equal(trainingDecision.ok, false);
  assert.equal(trainingDecision.code, "executor_mismatch");

  const agenticWithTraining = [
    "task_id       agentic-mismatch",
    "route         agentic",
    "executor      training",
  ].join("\n");
  const agenticDecision = routeInboxTask(agenticWithTraining, caps, {});
  assert.equal(agenticDecision.ok, false);
  assert.equal(agenticDecision.code, "executor_mismatch");
});

test("L2 ownership fence: agentic_executor refuses to write Claim or mutate inbox on non-agentic route", () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "l2-ownership-fence-"));
  try {
    const inboxPath = path.join(fixture, "chatgpt-inbox.md");
    const initial = [
      "---",
      "status: queued",
      "---",
      "## 現在這一份契約",
      "",
      "task_id       fence-non-agentic",
      "route         mechanical",
      "executor      auto",
      "project       automation-fixture",
      "Output        implementation",
      "",
    ].join("\n");
    fs.writeFileSync(inboxPath, initial, "utf8");

    const run = spawnSync(process.execPath, [path.join(__dirname, "agentic_executor.js")], {
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env,
        VAULT_WORKSPACE_ROOT: fixture,
        INBOX_PATH: inboxPath,
      },
    });
    assert.equal(run.status, 4, run.stderr);
    assert.match(run.stderr, /route rejected/);
    const after = fs.readFileSync(inboxPath, "utf8");
    assert.equal(after, initial);
    assert.doesNotMatch(after, /^## Executor Claim/m);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
