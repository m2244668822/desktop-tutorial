#!/usr/bin/env node
/**
 * Transport layer for Path B:
 *   fetch remote inbox → run inbox-executor once → optional commit/push Result
 *
 * Only touches 智能體/chatgpt-inbox.md. Does not pull the whole dirty vault by default.
 *
 * Env:
 *   VAULT_WORKSPACE_ROOT
 *   INBOX_SYNC_PULL=1   checkout inbox from origin/main before execute
 *   INBOX_SYNC_PUSH=1   commit+push inbox after done/blocked
 *   INBOX_SYNC_REMOTE=origin
 *   INBOX_SYNC_BRANCH=main
 *   INBOX_AUTO_APPROVE  passed through to executor
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readInbox, resolveInboxPath, contractHash, taskIdFromText } from "./inbox.js";
import { lookupAttempt, patchAttempt } from "./attempts.js";
import { commitInboxOnly, verifyPushScopeOnly } from "./inbox_commit_guard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vaultRoot = path.resolve(
  process.env.VAULT_WORKSPACE_ROOT || path.join(__dirname, "..", "..", "..", "..")
);
const inboxRel = path.join("智能體", "chatgpt-inbox.md");
const inboxPath = resolveInboxPath(vaultRoot);
const remote = process.env.INBOX_SYNC_REMOTE || "origin";
const branch = process.env.INBOX_SYNC_BRANCH || "main";
const doPull = process.env.INBOX_SYNC_PULL !== "0";
const doPush = process.env.INBOX_SYNC_PUSH === "1";

function log(msg) {
  process.stderr.write(`[inbox-sync] ${new Date().toISOString()} ${msg}\n`);
}

function git(args, opts = {}) {
  const r = spawnSync("git", args, {
    cwd: vaultRoot,
    encoding: "utf8",
    ...opts,
  });
  return r;
}

function mustGit(args) {
  const r = git(args);
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").slice(0, 500)}`);
  }
  return r.stdout || "";
}

function preflightProblem() {
  const r = git(["rev-parse", "--git-dir"]);
  if (r.status !== 0) return "git_dir_unreadable";
  const raw = (r.stdout || "").trim();
  const gitDir = path.isAbsolute(raw) ? raw : path.resolve(vaultRoot, raw);
  for (const name of ["rebase-merge", "rebase-apply", "MERGE_HEAD"]) {
    if (fs.existsSync(path.join(gitDir, name))) return name;
  }
  return null;
}

function remoteInboxText() {
  const spec = `${remote}/${branch}:${inboxRel.replace(/\\/g, "/")}`;
  const r = git(["show", spec]);
  return r.status === 0 ? r.stdout || "" : "";
}

log(`vault=${vaultRoot}`);
log(`pull=${doPull} push=${doPush} remote=${remote} branch=${branch}`);

{
  const problem = preflightProblem();
  if (problem) {
    log(`preflight_blocked reason=${problem}; no claim; remote_state_unchanged`);
    process.exit(0);
  }
}

// 1) fetch
{
  const r = git(["fetch", remote, branch]);
  if (r.status !== 0) {
    log(`fetch_failed: ${(r.stderr || "").slice(0, 300)}`);
    process.exit(2);
  }
  log("fetch_ok");
}

{
  const problem = preflightProblem();
  if (problem) {
    log(`preflight_blocked reason=${problem}; no claim; remote_state_unchanged`);
    process.exit(0);
  }
}

const remoteText = doPull ? remoteInboxText() : "";
if (remoteText) {
  const remoteTask = taskIdFromText(remoteText);
  const remoteHash = contractHash(remoteText);
  const prev = lookupAttempt(vaultRoot, remoteTask);
  if (prev && prev.hash === remoteHash && prev.auto_retry === false && prev.writeback_pending) {
    log(
      `retry_suppressed task_id=${remoteTask} trace_id=${prev.trace_id} code=${prev.code}; no new execution`
    );
    if (!doPush) {
      log("push_skipped writeback_pending; remote_state_unchanged");
      process.exit(0);
    }
    const authorName = process.env.GIT_AUTHOR_NAME || "inbox-sync";
    const authorEmail =
      process.env.GIT_AUTHOR_EMAIL || "inbox-sync@users.noreply.github.com";
    const pushEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    };
    const pull = spawnSync(
      "git",
      ["pull", "--rebase", "--autostash", remote, branch],
      { cwd: vaultRoot, encoding: "utf8", env: pushEnv }
    );
    if (pull.status !== 0) {
      log(`rebase_failed: ${(pull.stderr || pull.stdout || "").slice(0, 500)}`);
      log("remote_state_unchanged");
      process.exit(0);
    }
    const scopeCheck = verifyPushScopeOnly({
      vaultRoot,
      upstreamRef: `${remote}/${branch}`,
      inboxRel,
      env: pushEnv,
    });
    if (!scopeCheck.ok) {
      log(`push_blocked reason=${scopeCheck.code} extra_count=${scopeCheck.extraCount}; remote_state_unchanged`);
      process.exit(0);
    }
    const push = spawnSync("git", ["push", remote, `HEAD:${branch}`], {
      cwd: vaultRoot,
      encoding: "utf8",
      env: pushEnv,
    });
    if (push.status !== 0) {
      log(`push_failed: ${(push.stderr || push.stdout || "").slice(0, 500)}`);
      log("remote_state_unchanged");
      process.exit(0);
    }
    patchAttempt(vaultRoot, remoteTask, { pushed: true, writeback_pending: false });
    log("push_ok");
    process.exit(0);
  }
}

// 2) checkout remote inbox only (does not merge other files)
if (doPull) {
  const r = git(["checkout", `${remote}/${branch}`, "--", inboxRel]);
  if (r.status !== 0) {
    log(`checkout_inbox_failed: ${(r.stderr || "").slice(0, 300)}`);
    process.exit(3);
  }
  const { status } = readInbox(inboxPath);
  log(`inbox_after_pull status=${status}`);
}

// 3) run executor once (same process tree)
{
  const daemon = path.join(__dirname, "daemon.js");
  const env = {
    ...process.env,
    VAULT_WORKSPACE_ROOT: vaultRoot,
    INBOX_PATH: inboxPath,
  };
  const r = spawnSync(process.execPath, [daemon, "--once"], {
    cwd: path.dirname(daemon),
    env,
    encoding: "utf8",
  });
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    log(`executor_exit=${r.status}`);
    process.exit(r.status || 4);
  }
}

const after = readInbox(inboxPath);
log(`inbox_after_exec status=${after.status}`);

// 4) optional commit + push (inbox only)
if (!doPush) {
  log("push_skipped (set INBOX_SYNC_PUSH=1 to enable)");
  process.exit(0);
}

if (after.status !== "done" && after.status !== "blocked") {
  log(`push_skipped status=${after.status}`);
  process.exit(0);
}

const porcelain = git(["status", "--porcelain", "--", inboxRel]).stdout || "";
if (!porcelain.trim()) {
  log("push_skipped no_local_inbox_diff");
  process.exit(0);
}

const authorName = process.env.GIT_AUTHOR_NAME || "inbox-sync";
const authorEmail =
  process.env.GIT_AUTHOR_EMAIL || "inbox-sync@users.noreply.github.com";
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: authorName,
  GIT_AUTHOR_EMAIL: authorEmail,
  GIT_COMMITTER_NAME: authorName,
  GIT_COMMITTER_EMAIL: authorEmail,
};

const msg = `inbox-daemon: ${after.status} chatgpt-inbox (${new Date().toISOString()})`;
const commitResult = commitInboxOnly({
  vaultRoot,
  inboxRel,
  message: msg,
  env,
});
if (!commitResult.ok) {
  if (commitResult.code === "unrelated_staged_files") {
    log(
      `commit_blocked reason=${commitResult.code} count=${commitResult.unrelatedCount}; remote_state_unchanged`
    );
    patchAttempt(vaultRoot, taskIdFromText(after.text), {
      writeback_pending: true,
      pushed: false,
    });
    process.exit(0);
  }
  log(`${commitResult.code}: ${commitResult.detail || "commit scope guard rejected commit"}`);
  process.exit(5);
}
log("commit_ok");

// rebase onto remote to reduce non-fast-forward (autostash other dirt)
{
  const pull = spawnSync(
    "git",
    ["pull", "--rebase", "--autostash", remote, branch],
    { cwd: vaultRoot, encoding: "utf8", env }
  );
  if (pull.status !== 0) {
    log(`rebase_failed: ${(pull.stderr || pull.stdout || "").slice(0, 500)}`);
    log("remote_state_unchanged");
    const failed = readInbox(inboxPath);
    patchAttempt(vaultRoot, taskIdFromText(failed.text), {
      writeback_pending: true,
      pushed: false,
    });
    process.exit(0);
  }
  log("rebase_ok");
}

{
  const scopeCheck = verifyPushScopeOnly({
    vaultRoot,
    upstreamRef: `${remote}/${branch}`,
    inboxRel,
    env,
  });
  if (!scopeCheck.ok) {
    log(`push_blocked reason=${scopeCheck.code} extra_count=${scopeCheck.extraCount}; remote_state_unchanged`);
    const blocked = readInbox(inboxPath);
    patchAttempt(vaultRoot, taskIdFromText(blocked.text), {
      writeback_pending: true,
      pushed: false,
    });
    process.exit(0);
  }
  const push = spawnSync("git", ["push", remote, `HEAD:${branch}`], {
    cwd: vaultRoot,
    encoding: "utf8",
    env,
  });
  if (push.status !== 0) {
    log(`push_failed: ${(push.stderr || push.stdout || "").slice(0, 500)}`);
    log("remote_state_unchanged");
    const failed = readInbox(inboxPath);
    patchAttempt(vaultRoot, taskIdFromText(failed.text), {
      writeback_pending: true,
      pushed: false,
    });
    process.exit(0);
  }
  log("push_ok");
  const pushed = readInbox(inboxPath);
  patchAttempt(vaultRoot, taskIdFromText(pushed.text), {
    writeback_pending: false,
    pushed: true,
  });
}

process.exit(0);
