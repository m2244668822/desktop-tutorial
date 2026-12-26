import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classifyMechanicalActions, currentTaskId, setStatus, readInbox, topLevelSections } from "./inbox.js";
import { contractField } from "./executor_router.js";
import { executorIdentityFromEnvironment } from "./executor_identity.js";

export const INBOX_REL = "智能體/chatgpt-inbox.md";
const MARKER = "\n## Remote Claim v1\n\nclaim_json_b64: ";
const here = path.dirname(fileURLToPath(import.meta.url));
const fail = code => { throw Object.assign(new Error(code), { code }); };

function gitEnv(extra = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
  if (env.GITHUB_ACTIONS === "true") {
    if (!env.GITHUB_TOKEN) fail("github_token_missing");
    const auth = Buffer.from("x-access-token:" + env.GITHUB_TOKEN).toString("base64");
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    env.GIT_CONFIG_VALUE_0 = "AUTHORIZATION: basic " + auth;
  }
  return env;
}

function git(root, args, options = {}) {
  try {
    return execFileSync("git", args, {
      cwd: root, encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      env: gitEnv(options.env), input: options.input, stdio: ["pipe", "pipe", "pipe"]
    }).trimEnd();
  } catch (error) {
    if (error.code === "github_token_missing") throw error;
    fail("git_" + args[0] + "_failed");
  }
}

function durableWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  const fd = fs.openSync(temp, "wx", 0o600);
  try { fs.writeFileSync(fd, data, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}

export function readJournal(file) {
  if (!file || !path.isAbsolute(file)) fail("journal_path_required");
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail("journal_unreadable"); }
}

export function saveJournal(file, value) {
  durableWrite(file, JSON.stringify(value, null, 2) + "\n");
}

export function stopped(journalDir) {
  return !journalDir || !path.isAbsolute(journalDir) || fs.existsSync(path.join(journalDir, "STOP"));
}

export function readRemote(root) {
  git(root, ["fetch", "--no-tags", "origin", "refs/heads/main"]);
  const head = git(root, ["rev-parse", "--verify", "FETCH_HEAD"]);
  const blob = git(root, ["rev-parse", "--verify", head + ":" + INBOX_REL]);
  // Preserve the original trailing newline and all historical bytes.
  let text;
  try {
    text = execFileSync("git", ["show", head + ":" + INBOX_REL], {
      cwd: root, encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      env: gitEnv(), stdio: ["pipe", "pipe", "pipe"]
    });
  } catch { fail("remote_inbox_unreadable"); }
  return { head, blob, text };
}

function validateQueued(text) {
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!front || !/^status:\s*queued\s*$/m.test(front[1])) fail("not_queued");
  const id = currentTaskId(text);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}$/.test(id)) fail("invalid_task_id");
  if (contractField(text, "claim_protocol") !== "remote-v1" ||
      contractField(text, "route") !== "mechanical" ||
      contractField(text, "executor") !== "inbox-daemon") fail("protocol_contract_required");
  const parsed = classifyMechanicalActions(text);
  if (!parsed.ok || parsed.parsed.auto_approve || parsed.parsed.actions.length !== 1) fail("invalid_actions");
  const action = parsed.parsed.actions[0];
  const a = action?.args || {};
  if (action.tool !== "runtime.run_test" ||
      Object.keys(a).some(k => !["projectDir", "runner", "target", "timeoutSec"].includes(k)) ||
      a.projectDir !== "runtime/.mcp-automation-fixture" || a.runner !== "node_test" ||
      a.target !== "tests" || !Number.isInteger(a.timeoutSec) || a.timeoutSec < 1 || a.timeoutSec > 60) {
    fail("test_not_allowlisted");
  }
  return id;
}

function claimBlock(claim) {
  return MARKER + Buffer.from(JSON.stringify(claim)).toString("base64") + "\n";
}

function activeClaimSections(text) {
  const sections = topLevelSections(text);
  const start = sections.findIndex(s => s.heading === "## 現在這一份契約");
  if (start < 0) fail("current_contract_missing");
  const active = [];
  for (const section of sections.slice(start + 1)) {
    if (/^## (?:Executor Claim|Result|History|Links|待排入|待處理|過去任務)/.test(section.heading)) break;
    if (section.heading === "## Remote Claim v1") active.push(section);
  }
  return active;
}

function insertClaim(text, claim) {
  if (activeClaimSections(text).length) fail("prior_claim_present");
  const sections = topLevelSections(text);
  const start = sections.findIndex(s => s.heading === "## 現在這一份契約");
  const boundary = sections.slice(start + 1).find(s =>
    /^## (?:Executor Claim|Result|History|Links|待排入|待處理|過去任務)/.test(s.heading));
  const at = boundary?.start ?? text.length;
  return text.slice(0, at).trimEnd() + claimBlock(claim) + "\n" + text.slice(at);
}

export function extractRemoteClaim(text) {
  const sections = activeClaimSections(text);
  if (sections.length !== 1) fail("remote_claim_missing_or_ambiguous");
  const matches = [...sections[0].text.matchAll(/^claim_json_b64: ([A-Za-z0-9+/=]+)\r?$/gm)];
  if (matches.length !== 1) fail("remote_claim_missing_or_ambiguous");
  try { return JSON.parse(Buffer.from(matches[0][1], "base64").toString("utf8")); }
  catch { fail("remote_claim_invalid"); }
}

// Build a single-file commit using a private index. Never modify the checkout.
function publish(root, base, text, message) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-claim-index-"));
  const env = {
    GIT_INDEX_FILE: path.join(temp, "index"),
    GIT_AUTHOR_NAME: "inbox-claim", GIT_AUTHOR_EMAIL: "inbox-claim@users.noreply.github.com",
    GIT_COMMITTER_NAME: "inbox-claim", GIT_COMMITTER_EMAIL: "inbox-claim@users.noreply.github.com"
  };
  try {
    const blob = git(root, ["hash-object", "-w", "--stdin"], { input: text });
    git(root, ["read-tree", base], { env });
    git(root, ["update-index", "--add", "--cacheinfo", "100644," + blob + "," + INBOX_REL], { env });
    const tree = git(root, ["write-tree"], { env });
    const commit = git(root, ["commit-tree", tree, "-p", base, "-m", message], { env });
    // A normal fast-forward push rejects a competing sibling commit.
    git(root, ["push", "origin", commit + ":refs/heads/main"]);
    return commit;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function sameClaim(a, b) {
  return ["protocol", "task_id", "run_id", "operation_id", "trace_id", "claim_id",
    "source_commit", "source_blob", "executor_id", "expires_at"].every(k => a[k] === b[k]) &&
    JSON.stringify(a.executor_identity) === JSON.stringify(b.executor_identity);
}

export function verifyOwner(root, journal, { execution = true } = {}) {
  const remote = readRemote(root);
  if (!/^status:\s*claimed\s*$/m.test(remote.text)) fail("remote_not_claimed");
  if (!journal.claimed_blob || remote.blob !== journal.claimed_blob) fail("claimed_revision_changed");
  const claim = extractRemoteClaim(remote.text);
  if (!sameClaim(claim, journal.claim)) fail("remote_owner_mismatch");
  if (execution && (stopped(journal.journal_dir) || Date.now() >= Date.parse(claim.expires_at))) {
    fail("stopped_or_claim_expired");
  }
  if (execution) verifyCheckout(root, claim.source_commit);
  return remote;
}

function verifyCheckout(root, sourceCommit) {
  if (git(root, ["rev-parse", "HEAD"]) !== sourceCommit) fail("checkout_revision_changed");
  const changes = git(root, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching",
    "--", "runtime/.mcp-automation-fixture"]);
  if (changes) fail("test_fixture_not_clean");
}

export function saveToolEvidence(file, output) {
  readJournal(file);
  durableWrite(path.join(path.dirname(file), "tool-result.json"), JSON.stringify(output, null, 2) + "\n");
}

export function beforeClaimedAction(root, file) {
  const journal = readJournal(file);
  if (!["claimed", "executing"].includes(journal.phase)) fail("journal_not_executable");
  verifyOwner(root, journal);
  if (journal.phase === "claimed") {
    journal.phase = "executing";
    journal.started_at = new Date().toISOString();
    saveJournal(file, journal);
  }
  return journal;
}

export function validateClaimInput(root, file, text) {
  const journal = readJournal(file);
  const blob = git(root, ["hash-object", "--stdin"], { input: text });
  if (blob !== journal.claim.source_blob) fail("local_contract_changed");
  validateQueued(text);
}

export function finishClaim(root, file) {
  const journal = readJournal(file);
  if (journal.phase === "published") {
    const remote = readRemote(root);
    if (remote.blob !== journal.published_blob) fail("published_revision_changed");
    return { code: "already_published" };
  }
  if (journal.phase !== "completed") fail("needs_reconciliation");
  const result = readInbox(journal.result_file);
  if (!["done", "blocked"].includes(result.status)) fail("result_not_terminal");
  const resultHash = crypto.createHash("sha256").update(result.text).digest("hex");
  if (resultHash !== journal.result_sha256) fail("journal_result_changed");
  const metadata = "\n- run_id: " + journal.claim.run_id +
    "\n- operation_id: " + journal.claim.operation_id +
    "\n- source_blob: " + journal.claim.source_blob + "\n";
  const marker = "## Result（inbox-daemon 回寫）";
  if (!result.text.includes(marker)) fail("result_block_missing");
  const text = insertClaim(result.text.replace(marker, marker + "\n" + metadata), journal.claim);
  const expectedBlob = git(root, ["hash-object", "--stdin"], { input: text });
  const observed = readRemote(root);
  if (observed.blob === expectedBlob) {
    journal.phase = "published";
    journal.published_blob = expectedBlob;
    journal.readback_commit = observed.head;
    saveJournal(file, journal);
    return { code: "published", status: result.status, commit: observed.head, claim_id: journal.claim.claim_id };
  }
  const remote = verifyOwner(root, journal, { execution: false });
  // Recheck exact ownership after reading the local result, then publish once.
  const latest = verifyOwner(root, journal, { execution: false });
  if (latest.blob !== remote.blob) fail("remote_changed_before_result");
  const commit = publish(root, latest.head, text, "inbox: publish claimed result");
  const back = readRemote(root);
  if (!back.text.includes(claimBlock(journal.claim).trim()) ||
      !new RegExp("^status:\\s*" + result.status + "\\s*$", "m").test(back.text) ||
      !back.text.includes(metadata.trim())) fail("result_readback_mismatch");
  journal.phase = "published";
  journal.published_blob = expectedBlob;
  journal.result_commit = commit;
  journal.readback_commit = back.head;
  saveJournal(file, journal);
  return { code: "published", status: result.status, commit, claim_id: journal.claim.claim_id };
}

export function acquireRemoteClaim(root, journalDir, snapshot = null) {
  if (stopped(journalDir)) return { code: "stopped" };
  const remote = snapshot || readRemote(root);
  if (!/^status:\s*queued\s*$/m.test(remote.text)) return { code: "queue_empty" };
  const task = validateQueued(remote.text);
  if (activeClaimSections(remote.text).length) fail("prior_claim_present");
  verifyCheckout(root, remote.head);
  const identity = executorIdentityFromEnvironment();
  const now = Date.now();
  const claim = {
    protocol: "remote-v1", task_id: task, run_id: "run-" + crypto.randomUUID(),
    operation_id: "op-" + crypto.randomUUID(), trace_id: "trace-" + crypto.randomUUID(),
    claim_id: crypto.randomUUID(), executor_id: identity.executor_id, executor_identity: identity,
    source_commit: remote.head, source_blob: remote.blob,
    claimed_at: new Date(now).toISOString(), expires_at: new Date(now + 15 * 60 * 1000).toISOString()
  };
  const dir = path.join(journalDir, claim.claim_id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "journal.json");
  const resultFile = path.join(dir, "inbox.md");
  const journal = { claim, identity, journal_dir: journalDir, result_file: resultFile, phase: "prepared" };
  saveJournal(file, journal);
  const claimed = insertClaim(setStatus(remote.text, "claimed"), claim);
  journal.claimed_blob = git(root, ["hash-object", "--stdin"], { input: claimed });
  saveJournal(file, journal);
  try {
    journal.claim_commit = publish(root, remote.head, claimed, "inbox: claim " + task);
    journal.phase = "claimed";
    saveJournal(file, journal);
    verifyOwner(root, journal);
  } catch (error) {
    journal.phase = "claim_uncertain";
    journal.error = error.code || "claim_failed";
    saveJournal(file, journal);
    throw error;
  }
  durableWrite(resultFile, remote.text);
  return { code: "claimed", file };
}

export function executeRemoteClaim(root, file, { publishResult = true } = {}) {
  const journal = readJournal(file);
  if (journal.phase !== "claimed") fail("needs_reconciliation");
  verifyOwner(root, journal);
  const resultFile = journal.result_file;
  const identity = journal.identity;
  const child = spawnSync(process.execPath, [path.join(here, "daemon.js"), "--once", "--remote-claimed"], {
    cwd: root, encoding: "utf8", timeout: 180000,
    env: { ...process.env, VAULT_WORKSPACE_ROOT: root, INBOX_PATH: resultFile,
      INBOX_REMOTE_CLAIM_FILE: file, INBOX_EXECUTOR_IDENTITY: JSON.stringify(identity) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (child.status !== 0) {
    const interrupted = readJournal(file);
    interrupted.error = "daemon_failed_or_interrupted";
    interrupted.phase = "needs_reconciliation";
    saveJournal(file, interrupted);
    fail(interrupted.error);
  }
  const after = readJournal(file);
  const result = readInbox(resultFile);
  if (after.phase !== "executing" || !["done", "blocked"].includes(result.status)) fail("needs_reconciliation");
  after.phase = "completed";
  after.result_sha256 = crypto.createHash("sha256").update(result.text).digest("hex");
  saveJournal(file, after);
  if (!publishResult) return { code: "completed", status: result.status };
  return finishClaim(root, file);
}

export function runClaimOnce(root, journalDir) {
  const acquired = acquireRemoteClaim(root, journalDir);
  if (acquired.code !== "claimed") return acquired;
  return executeRemoteClaim(root, acquired.file);
}
