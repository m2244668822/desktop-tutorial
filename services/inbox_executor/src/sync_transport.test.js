import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recordAttempt } from "./attempts.js";
import { contractHash } from "./inbox.js";

const sync = process.env.SYNC_TEST_SCRIPT || fileURLToPath(new URL("./sync.js", import.meta.url));
const baseline = process.env.SYNC_TEST_BASELINE === "1";
const rel = "智能體/chatgpt-inbox.md";
function run(command, args, cwd, env) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60000 });
}
function git(cwd, ...args) {
  const r = run("git", args, cwd);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function fixture(t, queued = false, write = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-transport-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const work = path.join(root, "work");
  const bare = path.join(root, "remote.git");
  fs.mkdirSync(work);
  git(root, "init", "--bare", bare);
  git(work, "init", "-b", "fixture");
  git(work, "config", "user.name", "Fixture");
  git(work, "config", "user.email", "fixture@example.invalid");
  const inbox = path.join(work, rel);
  fs.mkdirSync(path.dirname(inbox), { recursive: true });
  const tool = write ? "workspace.create" : "workspace.read";
  const args = write ? { path: "new.md", content: "fixture" } : { path: "sample.md" };
  const text = [
    "---", "status: " + (queued ? "queued" : "done"), "---", "# Fixture", "",
    "## 現在這一份契約", "", "task_id       transport-fixture", "status        queued",
    "route         mechanical", "executor      auto", "Goal          fixture",
    "Output        checklist", "Done          fixture", "",
    "## Mechanical Actions", "", "```json", JSON.stringify({ actions: [{ tool, args }] }),
    "```", "", ...(queued ? [] : ["## Claim", "fixture claim", "", "## Result", "fixture result", ""])
  ].join("\n");
  fs.writeFileSync(inbox, text);
  fs.writeFileSync(path.join(work, "sample.md"), "fixture sample\n");
  git(work, "add", ".");
  git(work, "commit", "-m", "fixture base");
  git(work, "remote", "add", "origin", bare);
  git(work, "push", "-u", "origin", "fixture");
  const base = git(work, "rev-parse", "HEAD");
  const env = { ...process.env, VAULT_WORKSPACE_ROOT: work, INBOX_PATH: inbox,
    INBOX_SYNC_BRANCH: "fixture", INBOX_SYNC_PULL: queued ? "1" : "0",
    INBOX_SYNC_PUSH: "1", INBOX_AUTO_APPROVE: "0", GIT_TERMINAL_PROMPT: "0" };
  function invoke() { return run(process.execPath, [sync], work, env); }
  function prepareResult() {
    fs.appendFileSync(inbox, "\nlocal result artifact\n");
    recordAttempt(work, "transport-fixture", { hash: contractHash(text), code: "done",
      trace_id: "fixture-trace", auto_retry: false, pushed: false, writeback_pending: false,
      result_markdown: "fixture result" });
  }
  return { root, work, bare, inbox, text, env, base, invoke, prepareResult };
}
test("successful execution and transport read back the result", t => {
  const f = fixture(t, true);
  const r = f.invoke();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /push_ok/);
  const remote = git(f.bare, "show", "refs/heads/fixture:" + rel);
  assert.match(remote, /status: done/);
  assert.match(remote, /trace_id/);
  assert.equal(f.invoke().status, 0);
});
test("approval denial stays blocked even when transport succeeds", t => {
  const f = fixture(t, true, true);
  const r = f.invoke();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /approval_required/);
  assert.match(git(f.bare, "show", "refs/heads/fixture:" + rel), /status: blocked/);
  assert.equal(fs.existsSync(path.join(f.work, "new.md")), false);
});
test("push failure retains the local result and suppresses repeat execution", t => {
  const f = fixture(t);
  f.prepareResult();
  git(f.work, "remote", "set-url", "--push", "origin", path.join(f.root, "missing.git"));
  const r = f.invoke();
  assert.equal(r.status, baseline ? 0 : 7, r.stderr);
  assert.match(r.stderr, /push_failed/);
  assert.equal(git(f.bare, "rev-parse", "refs/heads/fixture"), f.base);
  assert.match(fs.readFileSync(f.inbox, "utf8"), /local result artifact/);
  const ledger = JSON.parse(fs.readFileSync(path.join(f.work, "runtime/.inbox-attempts.json")));
  assert.equal(ledger.tasks["transport-fixture"].writeback_pending, true);
  if (!baseline) assert.equal(ledger.tasks["transport-fixture"].transport_errors.at(-1).stage, "push");
  if (!baseline) {
    f.env.INBOX_SYNC_PULL = "1";
    const again = f.invoke();
    assert.equal(again.status, 7, again.stderr);
    assert.match(again.stderr, /writeback_pending/);
    assert.doesNotMatch(again.stderr, /detected queued/);
    assert.match(fs.readFileSync(f.inbox, "utf8"), /local result artifact/);
  }
});
test("rebase conflict reports failure and preserves the local commit", t => {
  const f = fixture(t);
  const other = path.join(f.root, "other");
  git(f.root, "clone", "--branch", "fixture", f.bare, other);
  git(other, "config", "user.name", "Fixture");
  git(other, "config", "user.email", "fixture@example.invalid");
  fs.appendFileSync(path.join(other, rel), "\nremote conflicting result\n");
  git(other, "add", "--", rel);
  git(other, "commit", "-m", "remote conflict");
  git(other, "push", "origin", "fixture");
  f.prepareResult();
  const r = f.invoke();
  assert.equal(r.status, baseline ? 0 : 7, r.stderr);
  assert.match(r.stderr, /rebase_failed/);
  assert.match(git(f.work, "show", "ORIG_HEAD:" + rel), /local result artifact/);
  assert.match(git(f.work, "show", "ORIG_HEAD:" + rel), /fixture claim/);
  assert.match(git(f.work, "show", "ORIG_HEAD:" + rel), /fixture result/);
  if (!baseline) {
    const ledger = JSON.parse(fs.readFileSync(path.join(f.work, "runtime/.inbox-attempts.json")));
    assert.equal(ledger.tasks["transport-fixture"].transport_errors.at(-1).category, "conflict");
  }
  if (!baseline) {
    const again = f.invoke();
    assert.equal(again.status, 7, again.stderr);
    assert.match(again.stderr, /preflight_blocked/);
  }
});
test("unreachable remote fails before execution", t => {
  const f = fixture(t, true);
  git(f.work, "remote", "set-url", "origin", path.join(f.root, "missing.git"));
  const r = f.invoke();
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /fetch_failed/);
  assert.match(fs.readFileSync(f.inbox, "utf8"), /status: queued/);
});


test("remote pending writeback never starts another execution or pushes unverified HEAD", t => {
  const f = fixture(t, true);
  recordAttempt(f.work, "transport-fixture", { hash: contractHash(f.text), code: "done",
    trace_id: "fixture-trace", auto_retry: false, writeback_pending: true });
  fs.writeFileSync(f.inbox, f.text.replace("transport-fixture", "different-task"));
  const r = f.invoke();
  assert.equal(r.status, 7, r.stderr);
  assert.match(r.stderr, /retry_suppressed/);
  assert.doesNotMatch(r.stderr, /detected queued|push_ok/);
  assert.equal(git(f.bare, "rev-parse", "refs/heads/fixture"), f.base);
  assert.match(fs.readFileSync(f.inbox, "utf8"), /different-task/);
});

test("local runner distinguishes task completion from daemon exit zero", t => {
  for (const denied of [false, true]) {
    const f = fixture(t, true, denied);
    const runner = fileURLToPath(new URL("./local_queue_runner.js", import.meta.url));
    const r = run(process.execPath, [runner, "--once"], f.work, f.env);
    assert.equal(r.status, denied ? 1 : 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.exit_code, 0);
    assert.equal(result.task_status, denied ? "blocked" : "done");
    assert.equal(result.ok, !denied);
    assert.equal(fs.existsSync(path.join(f.work, "new.md")), false);
  }
});
