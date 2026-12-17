import { spawnSync } from "node:child_process";

export function normalizeGitPath(filePath) {
  return String(filePath || "").replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function runGit(vaultRoot, args, env) {
  return spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: vaultRoot,
    encoding: "utf8",
    ...(env ? { env } : {}),
  });
}

function parseNulPaths(raw) {
  return String(raw || "")
    .split("\0")
    .filter(Boolean)
    .map(normalizeGitPath);
}

export function listStagedPaths(vaultRoot, env) {
  const res = runGit(vaultRoot, ["diff", "--cached", "--name-only", "-z"], env);
  if (res.status !== 0) {
    throw new Error(`git diff --cached failed: ${(res.stderr || res.stdout || "").slice(0, 300)}`);
  }
  return parseNulPaths(res.stdout);
}

export function findUnrelatedStagedPaths(vaultRoot, allowedRelPath, env) {
  const allowed = normalizeGitPath(allowedRelPath);
  return listStagedPaths(vaultRoot, env).filter((entry) => entry !== allowed);
}

export function listCommitPaths(vaultRoot, rev = "HEAD", env) {
  const res = runGit(
    vaultRoot,
    ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", rev],
    env
  );
  if (res.status !== 0) {
    throw new Error(`git diff-tree failed: ${(res.stderr || res.stdout || "").slice(0, 300)}`);
  }
  return parseNulPaths(res.stdout);
}

export function listUnpushedPaths(vaultRoot, upstreamRef, env) {
  const res = runGit(vaultRoot, ["diff", "--name-only", "-z", `${upstreamRef}..HEAD`], env);
  if (res.status !== 0) {
    throw new Error(`git diff ${upstreamRef}..HEAD failed: ${(res.stderr || res.stdout || "").slice(0, 300)}`);
  }
  return parseNulPaths(res.stdout);
}

export function commitInboxOnly({ vaultRoot, inboxRel, message, env }) {
  const allowed = normalizeGitPath(inboxRel);
  const unrelated = findUnrelatedStagedPaths(vaultRoot, allowed, env);
  if (unrelated.length > 0) {
    return {
      ok: false,
      code: "unrelated_staged_files",
      unrelatedCount: unrelated.length,
    };
  }

  const add = runGit(vaultRoot, ["add", "--", inboxRel], env);
  if (add.status !== 0) {
    return {
      ok: false,
      code: "stage_failed",
      detail: (add.stderr || add.stdout || "").slice(0, 400),
    };
  }

  const commit = runGit(vaultRoot, ["commit", "--only", "-m", message, "--", inboxRel], env);
  if (commit.status !== 0) {
    return {
      ok: false,
      code: "commit_failed",
      detail: (commit.stderr || commit.stdout || "").slice(0, 400),
    };
  }

  const committedPaths = listCommitPaths(vaultRoot, "HEAD", env);
  if (committedPaths.length !== 1 || committedPaths[0] !== allowed) {
    return {
      ok: false,
      code: "unexpected_commit_paths",
      committedCount: committedPaths.length,
    };
  }

  return { ok: true, code: "commit_ok", committedCount: 1 };
}

export function verifyPushScopeOnly({ vaultRoot, upstreamRef, inboxRel, env }) {
  const allowed = normalizeGitPath(inboxRel);
  const paths = listUnpushedPaths(vaultRoot, upstreamRef, env);
  const extra = paths.filter((entry) => entry !== allowed);
  if (extra.length > 0) {
    return {
      ok: false,
      code: "unpushed_non_inbox_paths",
      extraCount: extra.length,
    };
  }
  return { ok: true, code: "push_scope_ok", pathCount: paths.length };
}
