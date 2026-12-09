#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  readInbox,
  resolveInboxPath,
  setStatus,
  taskIdFromText,
  upsertNamedResult,
} from "./inbox.js";
import {
  executorIdentityFromEnvironment,
  executorIdentityMarkdown,
  upsertExecutorClaim,
  validateClaimResult,
} from "./executor_identity.js";
import { contractField, routeInboxTask } from "./executor_router.js";
import { buildTerminalResult, createOperationId } from "./operation.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_PATHS = Object.freeze({
  "moe-taxonomy-305-v1": {
    headlessContractPath: "llm-training/headless-training-contract.moe-taxonomy-305-candidate.json",
    trainingContractPath: "llm-training/llm-training-contract.moe-taxonomy-305-candidate.json",
  },
});
const CHILD_ENV_KEYS = Object.freeze([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "COMSPEC",
  "PATHEXT",
  "PROGRAMDATA",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "CUDA_PATH",
  "CUDA_HOME",
  "CUDA_VISIBLE_DEVICES",
  "CUBLAS_WORKSPACE_CONFIG",
  "WHITE_STUDIO_MODEL_SNAPSHOT",
  "WHITE_STUDIO_TRAINING_APPROVED_CONTRACT_SHA256",
]);

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function resolveRootFile(rootValue, relativePath) {
  const root = path.resolve(rootValue);
  const candidate = path.resolve(root, relativePath);
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return { ok: false, code: "training_profile_path_outside_workspace" };
  }
  let current = root;
  try {
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) {
        return { ok: false, code: "training_profile_path_symlink" };
      }
    }
    const resolved = fs.realpathSync(candidate);
    const realRelative = path.relative(fs.realpathSync(root), resolved);
    if (realRelative.startsWith("..") || path.isAbsolute(realRelative) || !fs.statSync(resolved).isFile()) {
      return { ok: false, code: "training_profile_path_outside_workspace" };
    }
    return { ok: true, path: resolved, relative: relative.replace(/\\/g, "/") };
  } catch {
    return { ok: false, code: "training_profile_file_missing" };
  }
}

export function inspectTrainingProfile(profile, expectedHash, workspaceRoot) {
  const spec = PROFILE_PATHS[String(profile || "").trim().toLowerCase()];
  if (!spec) return { ok: false, code: "training_profile_unsupported" };
  const headlessFile = resolveRootFile(workspaceRoot, spec.headlessContractPath);
  if (!headlessFile.ok) return headlessFile;
  const bytes = fs.readFileSync(headlessFile.path);
  const actualHash = sha256(bytes);
  if (!/^[0-9a-f]{64}$/i.test(String(expectedHash || "")) || actualHash !== String(expectedHash).toLowerCase()) {
    return { ok: false, code: "headless_contract_hash_mismatch", actualHash };
  }
  let headless;
  try {
    headless = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { ok: false, code: "headless_contract_invalid_json", actualHash };
  }
  if (!headless || typeof headless !== "object" || Array.isArray(headless)) {
    return { ok: false, code: "headless_contract_invalid_object", actualHash };
  }
  if (headless.training_contract_path !== spec.trainingContractPath) {
    return { ok: false, code: "training_contract_path_not_allowlisted", actualHash };
  }
  const trainingFile = resolveRootFile(workspaceRoot, spec.trainingContractPath);
  if (!trainingFile.ok) return { ...trainingFile, actualHash };
  let training;
  try {
    training = JSON.parse(fs.readFileSync(trainingFile.path, "utf8"));
  } catch {
    return { ok: false, code: "training_contract_invalid_json", actualHash };
  }
  if (!training || typeof training !== "object" || Array.isArray(training)) {
    return { ok: false, code: "training_contract_invalid_object", actualHash };
  }
  if (headless.status !== "approved" || headless.approval_state !== "approved") {
    return { ok: false, code: "headless_contract_not_approved", actualHash };
  }
  if (training.status !== "approved" || training.approval_state !== "approved" ||
      !String(training.approved_by || "").trim() || !String(training.approved_utc || "").trim()) {
    return { ok: false, code: "training_contract_not_approved", actualHash };
  }
  if (headless.contract_type !== "training" || headless.execution_mode !== "headless" ||
      headless.allow_publish !== false || headless.allow_promotion !== false ||
      headless.allow_review_artifact_upload !== true ||
      headless.require_clean_identity !== true || headless.result_evidence_required !== true) {
    return { ok: false, code: "headless_contract_policy_invalid", actualHash };
  }
  return {
    ok: true,
    profile: String(profile).trim().toLowerCase(),
    headlessContractPath: headlessFile.path,
    headlessContractRelative: headlessFile.relative,
    headlessContractSha256: actualHash,
    headless,
    trainingContractRelative: trainingFile.relative,
  };
}

function git(cwd, args, timeout = 30000) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    shell: false,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function writeOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${String(value)}\n`, "utf8");
  }
}

function runnerIdentity() {
  return executorIdentityFromEnvironment(process.env, new Date());
}

function operationIdentity(taskId, runId, attempt) {
  if (/^\d+$/.test(runId) && /^\d+$/.test(attempt)) {
    return `gha-${runId}-${attempt}-${taskId}`;
  }
  return createOperationId();
}

function terminalWrite({ inboxPath, text, taskId, operationId, traceId, runId, attempt, identity, status, details }) {
  const claimValidation = validateClaimResult(text, taskId, identity);
  if (!claimValidation.ok) {
    throw Object.assign(new Error(`training_claim_lost:${claimValidation.code}`), {
      code: "training_claim_lost",
    });
  }
  const resultMarkdown = buildTerminalResult({
    operationId,
    taskId,
    status,
    identityMarkdown: executorIdentityMarkdown(identity, claimValidation),
    details: [
      `- run_id：\`${runId || "local"}\``,
      `- trace_id：\`${traceId}\``,
      `- attempt：\`${attempt || "local"}\``,
      ...details,
    ],
  });
  let next = setStatus(text, status);
  next = upsertNamedResult(next, "## Result（training-executor 回寫）", resultMarkdown);
  next = next.replace(/\r?\n+$/, "\n");
  fs.writeFileSync(inboxPath, next, "utf8");
  return next;
}

function parseJsonOutput(stdout) {
  const source = String(stdout || "").trim();
  try {
    return JSON.parse(source);
  } catch {
    const start = source.indexOf("{");
    const end = source.lastIndexOf("}");
    if (start < 0 || end < start) return null;
    try { return JSON.parse(source.slice(start, end + 1)); } catch { return null; }
  }
}

function safeTaskName(taskId) {
  return String(taskId || "training")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "training";
}

function buildTrainingEnvironment() {
  const env = {};
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  return env;
}

function createIsolatedWorktree(repoRoot, baseSha, taskId) {
  const parent = path.resolve(process.env.RUNNER_TEMP || os.tmpdir());
  fs.mkdirSync(parent, { recursive: true });
  const target = path.join(parent, `wsd-training-${safeTaskName(taskId)}-${crypto.randomBytes(6).toString("hex")}`);
  const result = git(repoRoot, ["worktree", "add", "--detach", target, baseSha], 60000);
  if (result.status !== 0) {
    throw Object.assign(new Error("training_worktree_create_failed"), {
      code: "training_worktree_create_failed",
      detail: String(result.stderr || result.stdout || "").trim().slice(-1200),
    });
  }
  const actualSha = String(git(target, ["rev-parse", "HEAD"]).stdout || "").trim();
  const status = git(target, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (actualSha !== baseSha || status.status !== 0 || String(status.stdout || "").trim()) {
    git(repoRoot, ["worktree", "remove", "--force", target], 60000);
    throw Object.assign(new Error("training_worktree_identity_mismatch"), {
      code: "training_worktree_identity_mismatch",
    });
  }
  return target;
}

function removeOwnedWorktree(repoRoot, worktreeRoot) {
  if (!worktreeRoot) return;
  const tempRoot = path.resolve(process.env.RUNNER_TEMP || os.tmpdir());
  const resolved = path.resolve(worktreeRoot);
  const rel = path.relative(tempRoot, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
  git(repoRoot, ["worktree", "remove", "--force", resolved], 60000);
}

export function stageReviewArtifact(worktreeRoot, outputDir, trainingResult, evidencePath, taskId) {
  const summary = trainingResult.training_summary;
  const artifact = summary?.artifact;
  const bundlePath = artifact?.bundle_path;
  if (trainingResult.status !== "completed" || !bundlePath) return "";
  const resolvedOutput = path.resolve(worktreeRoot, outputDir);
  const resolvedBundle = path.resolve(resolvedOutput, bundlePath);
  const relativeBundle = path.relative(resolvedOutput, resolvedBundle);
  if (!relativeBundle || relativeBundle.startsWith("..") || path.isAbsolute(relativeBundle) ||
      !fs.statSync(resolvedBundle).isFile() || fs.lstatSync(resolvedBundle).isSymbolicLink()) {
    throw Object.assign(new Error("training_artifact_bundle_path_invalid"), {
      code: "training_artifact_bundle_path_invalid",
    });
  }
  const parent = path.resolve(process.env.RUNNER_TEMP || os.tmpdir());
  const artifactRoot = path.join(parent, `wsd-training-evidence-${safeTaskName(taskId)}-${crypto.randomBytes(6).toString("hex")}`);
  fs.mkdirSync(artifactRoot, { recursive: false });
  const stagedBundle = path.join(artifactRoot, "adapter-bundle.zip");
  fs.copyFileSync(resolvedBundle, stagedBundle);
  const stagedBundleSha256 = sha256(fs.readFileSync(stagedBundle));
  if (stagedBundleSha256 !== artifact.bundle_sha256) {
    throw Object.assign(new Error("training_artifact_bundle_copy_hash_mismatch"), {
      code: "training_artifact_bundle_copy_hash_mismatch",
    });
  }
  const resolvedEvidence = path.resolve(worktreeRoot, evidencePath);
  const relativeEvidence = path.relative(worktreeRoot, resolvedEvidence);
  if (relativeEvidence.startsWith("..") || path.isAbsolute(relativeEvidence) ||
      !fs.statSync(resolvedEvidence).isFile() || fs.lstatSync(resolvedEvidence).isSymbolicLink()) {
    throw Object.assign(new Error("training_result_evidence_path_invalid"), {
      code: "training_result_evidence_path_invalid",
    });
  }
  const evidence = JSON.parse(fs.readFileSync(resolvedEvidence, "utf8"));
  evidence.evidence_path = String(evidencePath).replace(/\\/g, "/");
  if (evidence.training_summary?.artifact) {
    evidence.training_summary.artifact.bundle_path = "adapter-bundle.zip";
  }
  fs.writeFileSync(
    path.join(artifactRoot, "headless-training-result.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
    "utf8"
  );
  const reviewManifest = {
    schema_version: "1.0.0",
    kind: "training_review_artifact",
    task_id: taskId,
    repository_commit: evidence.repository_commit || null,
    headless_contract_sha256: evidence.headless_contract_sha256 || null,
    training_contract_sha256: evidence.training_contract_sha256 || null,
    dataset_sha256: evidence.training_summary?.identity?.dataset_sha256 || null,
    adapter_bundle_sha256: stagedBundleSha256,
    headless_result_sha256: sha256(fs.readFileSync(path.join(artifactRoot, "headless-training-result.json"))),
    training_code_commit: evidence.training_summary?.identity?.code_commit || evidence.repository_commit || null,
    publish_allowed: false,
    promotion_allowed: false,
  };
  fs.writeFileSync(
    path.join(artifactRoot, "training-review-manifest.json"),
    `${JSON.stringify(reviewManifest, null, 2)}\n`,
    "utf8"
  );
  return artifactRoot;
}

function runTraining(worktreeRoot, profile) {
  const entrypoint = path.join(worktreeRoot, "llm-training", "scripts", "run_headless_training.py");
  if (!fs.existsSync(entrypoint)) {
    return { status: "blocked", code: "headless_training_entrypoint_missing", returnCode: null };
  }
  const timeoutSeconds = Math.max(1, Math.min(Number(profile.headless.timeout_seconds) || 1800, 3600));
  const child = spawnSync("py", ["-3.13", entrypoint, "--contract", profile.headlessContractPath], {
    cwd: worktreeRoot,
    encoding: "utf8",
    env: buildTrainingEnvironment(),
    shell: false,
    timeout: (timeoutSeconds + 60) * 1000,
    maxBuffer: 12 * 1024 * 1024,
  });
  if (child.error) {
    return {
      status: "failed",
      code: child.error.code === "ETIMEDOUT" ? "training_executor_timeout" : "training_python_launch_failed",
      returnCode: child.status,
      stdout: String(child.stdout || ""),
      stderr: String(child.stderr || "").slice(-1600),
      result: parseJsonOutput(child.stdout),
    };
  }
  const result = parseJsonOutput(child.stdout);
  return {
    status: result?.status || (child.status === 0 ? "unknown" : "failed"),
    code: result?.status === "blocked" ? "training_preflight_blocked" : child.status === 0 ? "training_result_unrecognized" : "training_process_failed",
    returnCode: child.status,
    stdout: String(child.stdout || ""),
    stderr: String(child.stderr || "").slice(-1600),
    result,
  };
}

export function runTrainingExecutor({
  inboxPath = process.env.INBOX_PATH || resolveInboxPath(path.resolve(process.env.VAULT_WORKSPACE_ROOT || path.join(__dirname, "..", "..", "..", ".."))),
  workspaceRoot = path.resolve(process.env.VAULT_WORKSPACE_ROOT || path.join(__dirname, "..", "..", "..", "..")),
  env = process.env,
  processRunner = runTraining,
} = {}) {
  if (!fs.existsSync(inboxPath)) return { ok: false, code: "inbox_missing", exitCode: 2 };
  const initial = readInbox(inboxPath);
  if (initial.status !== "queued") return { ok: false, code: "inbox_not_queued", exitCode: 0 };
  const taskId = taskIdFromText(initial.text);
  const decision = routeInboxTask(initial.text, {}, env);
  if (!decision.ok || decision.route !== "training" || decision.selected_executor !== "training") {
    return { ok: false, code: decision.code || "training_route_rejected", exitCode: 4 };
  }

  const runId = String(env.GITHUB_RUN_ID || "");
  const attempt = String(env.GITHUB_RUN_ATTEMPT || "");
  const traceId = crypto.randomUUID();
  const operationId = operationIdentity(taskId, runId, attempt);
  const profile = inspectTrainingProfile(
    decision.training_profile,
    decision.headless_contract_sha256,
    workspaceRoot
  );
  const identity = executorIdentityFromEnvironment(env, new Date());
  let running = setStatus(initial.text, "running");
  running = upsertExecutorClaim(running, taskId, identity);
  fs.writeFileSync(inboxPath, running, "utf8");

  const current = readInbox(inboxPath);
  const claimValidation = validateClaimResult(current.text, taskId, identity);
  if (!claimValidation.ok || current.status !== "running") {
    return { ok: false, code: claimValidation.code || "training_claim_not_persisted", exitCode: 6 };
  }

  const details = [
    `- route：\`training\``,
    `- requested_executor：\`${decision.requested_executor}\``,
    "- selected_executor：`training`",
    `- training_profile：\`${decision.training_profile}\``,
    `- headless_contract_sha256：\`${decision.headless_contract_sha256}\``,
    `- base_sha：\`${String(git(workspaceRoot, ["rev-parse", "HEAD"]).stdout || "").trim()}\``,
  ];

  if (!profile.ok) {
    const blocked = terminalWrite({
      inboxPath, text: current.text, taskId, operationId, traceId, runId, attempt,
      identity, status: "blocked", details: [...details, `- code：\`${profile.code}\``],
    });
    return { ok: false, code: profile.code, exitCode: 5, text: blocked };
  }

  const repoRootResult = git(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  const baseShaResult = git(workspaceRoot, ["rev-parse", "HEAD"]);
  if (repoRootResult.status !== 0 || baseShaResult.status !== 0 ||
      !/^[0-9a-f]{40}$/i.test(String(baseShaResult.stdout || "").trim())) {
    const blocked = terminalWrite({
      inboxPath, text: current.text, taskId, operationId, traceId, runId, attempt,
      identity, status: "blocked", details: [...details, "- code：`training_repository_identity_invalid`"],
    });
    return { ok: false, code: "training_repository_identity_invalid", exitCode: 5, text: blocked };
  }

  const repoRoot = path.resolve(String(repoRootResult.stdout || "").trim());
  const baseSha = String(baseShaResult.stdout || "").trim();
  let worktreeRoot = "";
  let stagedArtifactDir = "";
  let run = null;
  let headlessResultPath = "";
  let headlessResultSha256 = "";
  try {
    worktreeRoot = createIsolatedWorktree(repoRoot, baseSha, taskId);
    const worktreeProfile = inspectTrainingProfile(
      decision.training_profile,
      decision.headless_contract_sha256,
      worktreeRoot
    );
    if (!worktreeProfile.ok) {
      run = { status: "blocked", code: worktreeProfile.code, returnCode: null, result: null };
    } else {
      const expectedHeadlessPath = path.join(worktreeRoot, worktreeProfile.headlessContractRelative);
      run = processRunner(worktreeRoot, { ...worktreeProfile, headlessContractPath: expectedHeadlessPath });
      const evidenceRelative = worktreeProfile.headless.result_path;
      const resultFile = resolveRootFile(worktreeRoot, evidenceRelative);
      if (resultFile.ok && fs.existsSync(resultFile.path)) {
        headlessResultPath = resultFile.path;
        headlessResultSha256 = sha256(fs.readFileSync(resultFile.path));
        if (!run.result) {
          try { run.result = JSON.parse(fs.readFileSync(resultFile.path, "utf8")); } catch {}
        }
      }
      if (run.status === "completed" && run.result && headlessResultPath) {
        stagedArtifactDir = stageReviewArtifact(
          worktreeRoot,
          worktreeProfile.headless.output_dir,
          run.result,
          worktreeProfile.headless.result_path,
          taskId
        );
        if (stagedArtifactDir) writeOutput("artifact_dir", stagedArtifactDir);
      }
    }
  } catch (error) {
    run = {
      status: "failed",
      code: error.code || "training_executor_exception",
      returnCode: null,
      detail: String(error.detail || error.message || error).replace(/\r?\n/g, " ").slice(-1200),
    };
  } finally {
    removeOwnedWorktree(repoRoot, worktreeRoot);
  }

  const finalInbox = readInbox(inboxPath);
  const finalClaimValidation = validateClaimResult(finalInbox.text, taskId, identity);
  if (taskIdFromText(finalInbox.text) !== taskId || !finalClaimValidation.ok) {
    return { ok: false, code: "training_claim_lost_before_result", exitCode: 6 };
  }
  const result = run?.result;
  const bundle = result?.training_summary?.artifact;
  const artifactReady = Boolean(
    stagedArtifactDir && bundle && /^[0-9a-f]{64}$/i.test(String(bundle.bundle_sha256 || ""))
  );
  const completed = run?.status === "completed" && run?.returnCode === 0 &&
    result?.status === "completed" && artifactReady;
  const resultRelative = headlessResultPath
    ? path.relative(worktreeRoot, headlessResultPath).replace(/\\/g, "/")
    : "";
  const finalDetails = [
    ...details,
    `- headless_status：\`${run?.status || "failed"}\``,
    `- trainer_exit_code：${Number.isInteger(run?.returnCode) ? run.returnCode : "null"}`,
    resultRelative ? `- headless_result：\`${resultRelative}\`` : "- headless_result：`(not written)`",
    `- code：\`${completed ? "training_result_verified" : run?.status === "completed" && result?.status === "completed" && !artifactReady ? "training_review_artifact_missing" : run?.code || "training_not_completed"}\``,
    ...(Array.isArray(result?.reasons) ? result.reasons.map((reason) => `- block_reason：${String(reason).replace(/\r?\n/g, " ").slice(0, 500)}`) : []),
    ...(run?.detail ? [`- executor_detail：${run.detail}`] : []),
    ...(stagedArtifactDir ? ["- review_artifact_staged：`true`"] : ["- review_artifact_staged：`false`"]),
    `- result_sha256：\`${headlessResultSha256}\``,
    `- adapter_bundle_sha256：\`${result?.training_summary?.artifact?.bundle_sha256 || ""}\``,
    `- promotion_status：\`${result?.training_summary?.promotion?.status || "not_run"}\``,
  ];
  const updated = terminalWrite({
    inboxPath,
    text: finalInbox.text,
    taskId,
    operationId,
    traceId,
    runId,
    attempt,
    identity,
    status: completed ? "done" : "blocked",
    details: finalDetails,
  });
  writeOutput("training_status", completed ? "completed" : "blocked");
  process.stdout.write(`TRAINING_EXECUTOR_RESULT task_id=${taskId} status=${completed ? "done" : "blocked"} run_id=${runId || "local"}\n`);
  return { ok: completed, code: completed ? "training_result_verified" : run?.code || "training_not_completed", exitCode: completed ? 0 : 5, text: updated };
}

const executedAsScript = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (executedAsScript) {
  try {
    const result = runTrainingExecutor();
    process.exit(result.exitCode);
  } catch (error) {
    process.stderr.write(`training-executor: ${error.code || "training_executor_exception"}: ${String(error.message || error).replace(/\r?\n/g, " ").slice(0, 1200)}\n`);
    process.exit(5);
  }
}
