import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, fork, spawnSync } from "node:child_process";
import {
  acquireRemoteClaim, executeRemoteClaim, finishClaim, readJournal, saveJournal,
  readRemote, extractRemoteClaim, verifyOwner, INBOX_REL
} from "./remote_claim.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRepo = path.resolve(here, "../../..");
const base = path.resolve(process.env.CLAIM_FIXTURE_ROOT || os.tmpdir());
fs.mkdirSync(base, { recursive: true });
const emptyConfig = path.join(base, "empty-git-config");
if (!fs.existsSync(emptyConfig)) fs.writeFileSync(emptyConfig, "");
for (const key of Object.keys(process.env)) {
  if (/^(GIT_|GITHUB_|INBOX_)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
  INBOX_EXECUTOR_ID: "fixture-worker"
});

function git(cwd, ...args) {
  return execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "core.hooksPath=" + path.join(base, "no-hooks"), ...args
  ], { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trimEnd();
}

function contract(status = "queued") {
  return "---\nstatus: " + status + "\n---\n\n## 現在這一份契約\n\n" +
    "task_id synthetic-r09\nroute mechanical\nexecutor inbox-daemon\n" +
    "claim_protocol remote-v1\n\n## Mechanical Actions\n\n" +
    "\u0060\u0060\u0060json\n" + JSON.stringify({ auto_approve: false, actions: [{
      tool: "runtime.run_test", args: {
        projectDir: "runtime/.mcp-automation-fixture", runner: "node_test", target: "tests", timeoutSec: 60
      }
    }] }) + "\n\u0060\u0060\u0060\n\n## Result（歷史）\n\nhistorical-result-preserved\n";
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(base, "case-"));
  const remote = path.join(dir, "remote.git");
  const seed = path.join(dir, "seed");
  const a = path.join(dir, "a");
  const b = path.join(dir, "b");
  git(dir, "init", "--bare", "--initial-branch=main", remote);
  git(dir, "init", "--initial-branch=main", seed);
  fs.mkdirSync(path.dirname(path.join(seed, INBOX_REL)), { recursive: true });
  fs.writeFileSync(path.join(seed, INBOX_REL), contract());
  const tests = path.join(seed, "runtime", ".mcp-automation-fixture", "tests");
  fs.mkdirSync(tests, { recursive: true });
  fs.writeFileSync(path.join(tests, "smoke.test.cjs"),
    "require('node:test')('synthetic', () => { require('node:fs').appendFileSync('executions.log', 'run\\n'); });\n");
  git(seed, "add", "--", ".");
  git(seed, "commit", "-m", "synthetic seed");
  git(seed, "push", remote, "HEAD:main");
  git(dir, "clone", "--no-hardlinks", remote, a);
  git(dir, "clone", "--no-hardlinks", remote, b);
  return { dir, remote, a, b, journal: path.join(dir, "journals") };
}

function count(root) {
  const file = path.join(root, "runtime", ".mcp-automation-fixture", "executions.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").length : 0;
}

function changeRemote(f, change) {
  git(f.b, "fetch", "origin");
  git(f.b, "checkout", "--detach", "origin/main");
  const file = path.join(f.b, INBOX_REL);
  fs.writeFileSync(file, change(fs.readFileSync(file, "utf8")));
  git(f.b, "add", "--", INBOX_REL);
  git(f.b, "commit", "-m", "synthetic fault");
  git(f.b, "push", "origin", "HEAD:main");
}

function worker(root, journal) {
  const snapshot = readRemote(root);
  process.send({ ready: true, blob: snapshot.blob });
  process.once("message", () => {
    try {
      const result = acquireRemoteClaim(root, journal, snapshot);
      const outcome = result.code === "claimed" ? executeRemoteClaim(root, result.file) : result;
      process.send({ outcome });
    } catch (e) {
      process.send({ error: e.code || "claim_failed" });
    } finally { process.disconnect(); }
  });
}

if (process.argv[2] === "--worker") {
  process.env.INBOX_EXECUTOR_ID = process.argv[5];
  worker(process.argv[3], process.argv[4]);
} else {
  test("two independent checkouts race on the same remote revision", { timeout: 120000 }, async () => {
    const f = fixture();
    const start = (root, id) => {
      const child = fork(fileURLToPath(import.meta.url), ["--worker", root, f.journal, id],
        { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      let readyResolve, doneResolve, outcome;
      const ready = new Promise(resolve => { readyResolve = resolve; });
      const done = new Promise(resolve => { doneResolve = resolve; });
      child.on("message", msg => {
        if (msg.ready) readyResolve(msg);
        else outcome = msg;
      });
      child.on("exit", code => { readyResolve({ failed: code }); doneResolve(outcome || { failed: code }); });
      return { child, ready, done };
    };
    const workers = [start(f.a, "fixture-a"), start(f.b, "fixture-b")];
    const ready = await Promise.all(workers.map(w => w.ready));
    assert.ok(ready.every(x => x.ready));
    assert.equal(ready[0].blob, ready[1].blob);
    workers.forEach(w => w.child.send("go"));
    const results = await Promise.all(workers.map(w => w.done));
    assert.equal(results.filter(x => x.outcome?.code === "published").length, 1);
    assert.equal(results.filter(x => x.error === "git_push_failed").length, 1);
    assert.equal(count(f.a) + count(f.b), 1);
    const remote = readRemote(f.a);
    assert.match(remote.text, /^status: done$/m);
    assert.match(remote.text, /historical-result-preserved/);
    const claim = extractRemoteClaim(remote.text);
    for (const field of ["task_id", "run_id", "operation_id", "trace_id", "source_blob"]) {
      assert.ok(claim[field]);
      assert.ok(remote.text.includes(claim[field]));
    }
  });

  test("readback mismatch prevents execution", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    changeRemote(f, text => text.replace("claim_json_b64: ", "claim_json_b64: AAAA"));
    assert.throws(() => executeRemoteClaim(f.a, acquired.file));
    assert.equal(count(f.a), 0);
  });

  test("offline before claim performs no action", () => {
    const f = fixture(), offline = f.remote + "-offline";
    fs.renameSync(f.remote, offline);
    try { assert.throws(() => acquireRemoteClaim(f.a, f.journal)); }
    finally { fs.renameSync(offline, f.remote); }
    assert.equal(count(f.a), 0);
  });

  test("offline after claim cannot start an action", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal), offline = f.remote + "-offline";
    fs.renameSync(f.remote, offline);
    try { assert.throws(() => executeRemoteClaim(f.a, acquired.file)); }
    finally { fs.renameSync(offline, f.remote); }
    assert.equal(count(f.a), 0);
  });

  test("completed result survives failed publication and resumes without reexecution", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    assert.equal(executeRemoteClaim(f.a, acquired.file, { publishResult: false }).code, "completed");
    const offline = f.remote + "-offline";
    fs.renameSync(f.remote, offline);
    try { assert.throws(() => finishClaim(f.a, acquired.file)); }
    finally { fs.renameSync(offline, f.remote); }
    assert.equal(readJournal(acquired.file).phase, "completed");
    assert.equal(finishClaim(f.a, acquired.file).status, "done");
    assert.equal(count(f.a), 1);
    assert.equal(finishClaim(f.a, acquired.file).code, "already_published");
  });

  test("unknown execution and expired claim never authorize a retry", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    const journal = readJournal(acquired.file);
    journal.phase = "executing";
    saveJournal(acquired.file, journal);
    assert.throws(() => executeRemoteClaim(f.a, acquired.file), /needs_reconciliation/);
    assert.throws(() => finishClaim(f.a, acquired.file), /needs_reconciliation/);
    assert.equal(acquireRemoteClaim(f.b, f.journal).code, "queue_empty");
    const expired = readJournal(acquired.file);
    expired.claim.expires_at = "2000-01-01T00:00:00.000Z";
    // A matching expired remote claim still cannot authorize execution.
    changeRemote(f, text => text.replace(/claim_json_b64: [A-Za-z0-9+/=]+/,
      "claim_json_b64: " + Buffer.from(JSON.stringify(expired.claim)).toString("base64")));
    expired.claimed_blob = readRemote(f.a).blob;
    assert.throws(() => verifyOwner(f.a, expired), /stopped_or_claim_expired/);
    assert.equal(count(f.a), 0);
  });

  test("empty queue and stop flag do not claim or execute", () => {
    const f = fixture();
    fs.mkdirSync(f.journal);
    fs.writeFileSync(path.join(f.journal, "STOP"), "");
    assert.equal(acquireRemoteClaim(f.a, f.journal).code, "stopped");
    assert.match(readRemote(f.a).text, /^status: queued$/m);
    const other = fixture();
    changeRemote(other, () => contract("done"));
    assert.equal(acquireRemoteClaim(other.a, other.journal).code, "queue_empty");
    assert.equal(count(f.a) + count(other.a), 0);
  });

  test("stop after claim blocks execution", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    fs.writeFileSync(path.join(f.journal, "STOP"), "");
    assert.throws(() => executeRemoteClaim(f.a, acquired.file), /stopped_or_claim_expired/);
    assert.equal(count(f.a), 0);
  });

  test("changed remote contract with unchanged claim is rejected", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    changeRemote(f, text => text.replace("priority normal", "priority high") + "\nchanged contract\n");
    assert.throws(() => executeRemoteClaim(f.a, acquired.file), /claimed_revision_changed/);
    assert.equal(count(f.a), 0);
  });

  test("lost publication acknowledgement reconciles without reexecution", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    assert.equal(executeRemoteClaim(f.a, acquired.file).status, "done");
    const journal = readJournal(acquired.file);
    journal.phase = "completed";
    delete journal.published_blob;
    saveJournal(acquired.file, journal);
    assert.equal(finishClaim(f.a, acquired.file).status, "done");
    assert.equal(count(f.a), 1);
  });

  test("changed local input is rejected", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    const journal = readJournal(acquired.file);
    fs.appendFileSync(journal.result_file, "\nchanged\n");
    assert.throws(() => executeRemoteClaim(f.a, acquired.file));
    assert.equal(count(f.a), 0);
  });

  test("sync CLI publishes once and exits on an empty queue", () => {
    const f = fixture();
    const cli = path.join(here, "sync.js");
    const env = { ...process.env, VAULT_WORKSPACE_ROOT: f.a, INBOX_CLAIM_JOURNAL_DIR: f.journal };
    const first = spawnSync(process.execPath, [cli, "--claim-once"], { env, encoding: "utf8", timeout: 90000 });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).status, "done");
    const second = spawnSync(process.execPath, [cli, "--claim-once"], { env, encoding: "utf8", timeout: 90000 });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).code, "queue_empty");
    assert.equal(count(f.a), 1);
  });

  test("unapproved actions and dirty test fixtures are rejected before claim", () => {
    const f = fixture();
    const extra = path.join(f.a, "runtime", ".mcp-automation-fixture", "tests", "extra.test.cjs");
    fs.writeFileSync(extra, "throw new Error('must not run');\n");
    assert.throws(() => acquireRemoteClaim(f.a, f.journal), /test_fixture_not_clean/);
    assert.match(readRemote(f.a).text, /^status: queued$/m);
    const other = fixture();
    changeRemote(other, text => text.replace("runtime.run_test", "workspace.patch"));
    git(other.a, "fetch", "origin");
    git(other.a, "checkout", "--detach", "origin/main");
    assert.throws(() => acquireRemoteClaim(other.a, other.journal), /test_not_allowlisted/);
    assert.match(readRemote(other.a).text, /^status: queued$/m);
  });

  test("legacy daemon can execute a stale queued checkout despite a new claim", () => {
    const f = fixture(), acquired = acquireRemoteClaim(f.a, f.journal);
    assert.equal(acquired.code, "claimed");
    const legacy = path.join(f.dir, "legacy-fixture");
    const services = path.join(legacy, "services");
    for (const service of ["inbox_executor", "vault_workspace_mcp"]) {
      const dest = path.join(services, service);
      fs.mkdirSync(dest, { recursive: true });
      fs.cpSync(path.join(runtimeRepo, "services", service, "src"), path.join(dest, "src"), { recursive: true });
      fs.copyFileSync(path.join(runtimeRepo, "services", service, "package.json"), path.join(dest, "package.json"));
    }
    const original = git(runtimeRepo, "show",
      "c2fb6ec4cddc020559de657c29ddb6d0ad45026d:services/inbox_executor/src/daemon.js");
    fs.writeFileSync(path.join(services, "inbox_executor", "src", "daemon.js"), original + "\n");
    const inbox = path.join(f.b, INBOX_REL);
    fs.writeFileSync(inbox, contract());
    const run = spawnSync(process.execPath, [path.join(services, "inbox_executor", "src", "daemon.js"), "--once"], {
      cwd: f.b, env: { ...process.env, VAULT_WORKSPACE_ROOT: f.b, INBOX_PATH: inbox },
      encoding: "utf8", timeout: 90000
    });
    assert.equal(run.status, 0);
    assert.equal(count(f.b), 1);
    assert.match(readRemote(f.a).text, /^status: claimed$/m);
  });
}
