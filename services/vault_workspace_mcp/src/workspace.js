import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { checkedWorkspaceRoot, checkedWorkspacePath, readWorkspaceFile, patchWorkspaceFile, createWorkspaceFile, appendWorkspaceRecord, workspaceSourceIdentity } from "./path_containment.js";
import {
  assertApproval,
  needsApproval,
  riskForTool,
} from "./permission.js";

export function pickWindowsExecutable(whereOutput) {
  const candidates = String(whereOutput || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (candidates.length === 0) return "";
  const rank = (filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".exe" || ext === ".com") return 0;
    if (ext === ".cmd" || ext === ".bat") return 1;
    if (ext === ".ps1") return 2;
    return ext ? 3 : 4;
  };
  return candidates
    .map((filePath, index) => ({ filePath, index, score: rank(filePath) }))
    .sort((a, b) => (a.score - b.score) || (a.index - b.index))[0].filePath;
}

// cmd.exe expands percent expressions even inside quotes. Reject such paths
// instead of interpreting them as shell syntax. Probe arguments are fixed.
export function windowsBatchProbeArgs(file, args) {
  if (typeof file !== "string" || /[%"\r\n]/.test(file) ||
      !args.every(arg => typeof arg === "string" && /^[a-zA-Z0-9_-]+$/.test(arg))) {
    return null;
  }
  return ["/d", "/s", "/c", `""${file}" ${args.join(" ")}"`];
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function unifiedDiff(filePath, before, after) {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const lines = [`--- a/${filePath}`, `+++ b/${filePath}`];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (left !== undefined && right === undefined) lines.push(`-${left}`);
    else if (left === undefined && right !== undefined) lines.push(`+${right}`);
    else {
      lines.push(`-${left}`);
      lines.push(`+${right}`);
    }
  }
  return lines.join("\n");
}

export class VaultWorkspace {
  constructor({
    workspaceRoot,
    auditDir,
    trashDir,
    autoApprove = false,
    isolateState = false,
  }) {
    this.root = checkedWorkspaceRoot(workspaceRoot);
    this.isolateState = isolateState;
    this.auditDir = isolateState ? checkedWorkspacePath(this.root, auditDir, { allowMissing: true }) : path.resolve(auditDir);
    this.trashDir = isolateState ? checkedWorkspacePath(this.root, trashDir, { allowMissing: true }) : path.resolve(trashDir);
    if (isolateState && [this.auditDir, this.trashDir].some(dir => path.relative(this.root, dir) === "")) {
      throw Object.assign(new Error("state_root_overlap"), { code: "state_root_overlap" });
    }
    if (isolateState && [path.relative(this.auditDir, this.trashDir), path.relative(this.trashDir, this.auditDir)]
      .some(rel => rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)))) {
      throw Object.assign(new Error("state_directories_overlap"), { code: "state_directories_overlap" });
    }
    this.autoApprove = autoApprove;
    this.sessionId = crypto.randomUUID();
    this.patchProposals = new Map();
    fs.mkdirSync(this.auditDir, { recursive: true });
    fs.mkdirSync(this.trashDir, { recursive: true });
    if (isolateState) {
      checkedWorkspacePath(this.root, this.auditDir);
      checkedWorkspacePath(this.root, this.trashDir);
    }
  }

  resolve(relOrAbs) {
    const target = checkedWorkspacePath(this.root, relOrAbs, { allowMissing: true });
    if (this.isolateState && path.relative(this.root, target).split(path.sep).some(part => /^\.mcp-session-/i.test(part))) {
      throw Object.assign(new Error("workspace_state_access_denied"), { code: "workspace_state_access_denied" });
    }
    if (this.isolateState && [this.auditDir, this.trashDir].some(dir => {
      const rel = path.relative(dir, target);
      return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
    })) {
      throw Object.assign(new Error("workspace_state_access_denied"), { code: "workspace_state_access_denied" });
    }
    return target;
  }

  assertMutableTarget(target) {
    const contains = (parent, child) => {
      const rel = path.relative(parent, child);
      return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
    };
    if (target === this.root || (this.isolateState && [this.auditDir, this.trashDir].some(dir => contains(target, dir)))) {
      throw Object.assign(new Error("workspace_state_access_denied"), { code: "workspace_state_access_denied" });
    }
  }

  rel(absPath) {
    return path.relative(this.root, absPath).split(path.sep).join("/");
  }

  audit(event) {
    const row = {
      ts: new Date().toISOString(),
      session_id: this.sessionId,
      ...event,
    };
    const line = JSON.stringify(row) + "\n";
    const auditFile = this.isolateState
      ? checkedWorkspacePath(this.root, path.join(this.auditDir, "mcp-audit.jsonl"), { allowMissing: true })
      : path.join(this.auditDir, "mcp-audit.jsonl");
    if (this.isolateState) appendWorkspaceRecord(this.root, auditFile, line);
    else fs.appendFileSync(auditFile, line, "utf8");
    return row;
  }

  async list({ dir = ".", maxEntries = 200 } = {}) {
    const target = this.resolve(dir);
    const entries = await fsp.readdir(target, { withFileTypes: true });
    const visible = entries.filter(e => {
      try { this.resolve(path.join(target, e.name)); return true; } catch { return false; }
    });
    const out = visible.slice(0, maxEntries).map((e) => ({
      name: e.name,
      type: e.isDirectory() ? "dir" : "file",
      path: this.rel(path.join(target, e.name)),
    }));
    this.audit({ tool: "workspace.list", risk: "L0", target: this.rel(target), count: out.length });
    return { workspace_root: this.root, entries: out };
  }

  async search({ query, dir = ".", maxHits = 50 } = {}) {
    if (typeof query !== "string" || !query || query.length > 512) {
      throw Object.assign(new Error("query_invalid"), { code: "query_invalid" });
    }
    if (!Number.isSafeInteger(maxHits) || maxHits < 1 || maxHits > 200) {
      throw Object.assign(new Error("search_limit_invalid"), { code: "search_limit_invalid" });
    }
    const start = this.resolve(dir);
    const hits = [];
    const budget = { entries: 0, files: 0, bytes: 0, truncated: false };
    const walk = async (current, depth) => {
      if (depth > 32) { budget.truncated = true; return; }
      let entries;
      try { entries = await fsp.readdir(current, { withFileTypes: true }); }
      catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (hits.length >= maxHits || budget.entries >= 10000 || budget.files >= 2000 ||
            budget.bytes >= 32 * 1024 * 1024) { budget.truncated = true; return; }
        budget.entries++;
        if ([".git", "node_modules", "runtime"].includes(entry.name)) continue;
        let full;
        try { full = this.resolve(path.join(current, entry.name)); } catch { continue; }
        if (entry.isDirectory()) { await walk(full, depth + 1); continue; }
        if (!entry.isFile() || !/\.(md|txt|json|js|cjs|mjs|ts|py|css|html)$/i.test(entry.name)) continue;
        budget.files++;
        let size;
        try { size = (await fsp.stat(full)).size; } catch { continue; }
        // Skip oversized files and stop before exceeding the total read budget.
        if (size > 1024 * 1024 || size > 32 * 1024 * 1024 - budget.bytes) {
          budget.truncated = true; continue;
        }
        let text;
        try {
          text = await readWorkspaceFile(this.root, full, Math.min(1024 * 1024, 32 * 1024 * 1024 - budget.bytes));
        } catch (error) {
          if (error.code === "workspace_file_limit") budget.truncated = true;
          continue;
        }
        // UTF-8 replacement characters can overcount malformed input. Charge
        // conservatively so a file growing after stat cannot bypass the budget.
        budget.bytes += Buffer.byteLength(text, "utf8");
        if (text.includes(query)) hits.push({ path: this.rel(full), preview: text.slice(0, 120) });
      }
    };
    await walk(start, 0);
    this.audit({ tool: "workspace.search", risk: "L0", query_sha256: sha256(query),
      hits: hits.length, scanned_files: budget.files, scanned_bytes: budget.bytes, truncated: budget.truncated });
    return { query, hits, truncated: budget.truncated };
  }

  async read({ path: rel }) {
    const target = this.resolve(rel);
    const content = await readWorkspaceFile(this.root, target);
    const hash = sha256(content);
    this.audit({ tool: "workspace.read", risk: "L0", target: this.rel(target), hash });
    return { path: this.rel(target), content, hash };
  }

  _approvalOrAuto(level, draft) {
    if (this.autoApprove && (level === "L1" || level === "L2" || level === "L3")) {
      return {
        approved: true,
        action_id: draft.action_id,
        diff_hash: draft.diff_hash,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      };
    }
    return draft.approval;
  }

  assertBoundApproval(level, approval, diffHash) {
    assertApproval(level, approval);
    if (needsApproval(level) && approval?.diff_hash !== diffHash) {
      throw Object.assign(new Error("diff_hash_mismatch"), { code: "diff_hash_mismatch" });
    }
  }

  rememberProposal(proposal, binding) {
    if (this.patchProposals.size >= 256) this.patchProposals.delete(this.patchProposals.keys().next().value);
    this.patchProposals.set(proposal.action_id, { ...binding, expires_at: Date.now() + 600_000 });
  }

  consumeProposal(approval, binding) {
    const proposal = this.patchProposals.get(approval?.action_id);
    if (!proposal || Date.now() > proposal.expires_at ||
        Object.entries(binding).some(([key, value]) => proposal[key] !== value)) {
      throw Object.assign(new Error("operation_proposal_missing_or_stale"), { code: "operation_proposal_missing_or_stale" });
    }
    this.patchProposals.delete(approval.action_id);
  }

  async proposeOperation({ operation, from, to, path: rel }) {
    if (!["move", "trash"].includes(operation)) throw Object.assign(new Error("operation_invalid"), { code: "operation_invalid" });
    const src = this.resolve(operation === "move" ? from : rel);
    this.assertMutableTarget(src);
    const dst = operation === "move" ? this.resolve(to) : null;
    if (dst) this.assertMutableTarget(dst);
    const source = this.rel(src);
    const destination = dst ? this.rel(dst) : null;
    const source_identity = await workspaceSourceIdentity(this.root, src);
    const diff_hash = sha256(JSON.stringify({ operation, source, destination, source_identity }));
    const proposal = { action_id: crypto.randomUUID(), operation, source, destination, diff_hash };
    this.rememberProposal(proposal, { ...proposal, source_identity });
    this.audit({ tool: "workspace.propose_operation", risk: "L0", operation, source, destination, diff_hash });
    return proposal;
  }

  async create({ path: rel, content = "", approval }) {
    const level = riskForTool("workspace.create");
    const target = this.resolve(rel);
    if (fs.existsSync(target)) {
      throw Object.assign(new Error("file_exists"), { code: "file_exists" });
    }
    const action_id = crypto.randomUUID();
    const diff = unifiedDiff(this.rel(target), "", content);
    const diff_hash = sha256(diff);
    const approved = this._approvalOrAuto(level, { action_id, diff_hash, approval });
    this.assertBoundApproval(level, approved, diff_hash);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await createWorkspaceFile(this.root, target, content);
    const hash = sha256(content);
    const row = this.audit({
      tool: "workspace.create",
      risk: level,
      target: this.rel(target),
      action_id,
      diff_hash,
      hash,
      approval: approved?.action_id ?? null,
    });
    return { path: this.rel(target), hash, action_id, diff_hash, audit: row };
  }

  async patch({ path: rel, content, approval }) {
    const level = riskForTool("workspace.patch");
    const target = this.resolve(rel);
    const before = await readWorkspaceFile(this.root, target);
    const after = content;
    let action_id = crypto.randomUUID();
    const diff = unifiedDiff(this.rel(target), before, after);
    const diff_hash = sha256(diff);
    const draft = { action_id, diff_hash, before_hash: sha256(before), diff, approval };
    const approved = this._approvalOrAuto(level, draft);
    this.assertBoundApproval(level, approved, diff_hash);
    action_id = approved.action_id;
    if (!this.autoApprove) {
      const proposal = this.patchProposals.get(action_id);
      if (!proposal || Date.now() > proposal.expires_at || proposal.path !== this.rel(target) || proposal.diff_hash !== diff_hash ||
          proposal.before_hash !== draft.before_hash || proposal.after_hash !== sha256(after)) {
        throw Object.assign(new Error("patch_proposal_missing_or_stale"), { code: "patch_proposal_missing_or_stale" });
      }
      // A proposal can be applied once in this server session.
      this.patchProposals.delete(action_id);
    }
    await patchWorkspaceFile(this.root, target, draft.before_hash, after, sha256);
    const hash = sha256(after);
    const row = this.audit({
      tool: "workspace.patch",
      risk: level,
      target: this.rel(target),
      action_id,
      diff_hash,
      before_hash: draft.before_hash,
      hash,
      approval: approved.action_id,
    });
    return { path: this.rel(target), hash, action_id, diff_hash, diff, audit: row };
  }

  /** Propose patch without writing — for approval flow. */
  async proposePatch({ path: rel, content }) {
    const target = this.resolve(rel);
    const before = await readWorkspaceFile(this.root, target);
    const diff = unifiedDiff(this.rel(target), before, content);
    const proposal = {
      path: this.rel(target),
      before_hash: sha256(before),
      after_hash: sha256(content),
      diff,
      diff_hash: sha256(diff),
      action_id: crypto.randomUUID(),
      risk: riskForTool("workspace.patch"),
    };
    // Bound memory even if a client repeatedly requests proposals.
    this.rememberProposal(proposal, {
      path: proposal.path, diff_hash: proposal.diff_hash,
      before_hash: proposal.before_hash, after_hash: proposal.after_hash,
    });
    this.audit({
      tool: "workspace.propose_patch",
      risk: "L0",
      target: proposal.path,
      diff_hash: proposal.diff_hash,
      before_hash: proposal.before_hash,
      after_hash: proposal.after_hash,
    });
    return proposal;
  }

  runtimeCapabilities() {
    const locator = process.platform === "win32" ? "where.exe" : "which";
    const commands = ["git", "node", "python", "py", "code", "cursor", "agent", "codex"];
    const locations = {};
    const available = {};

    for (const command of commands) {
      if (command === "codex" && process.platform === "win32" &&
          process.env.WHITE_STUDIO_CODEX_BIN && fs.existsSync(process.env.WHITE_STUDIO_CODEX_BIN)) {
        locations[command] = process.env.WHITE_STUDIO_CODEX_BIN;
        available[command] = true;
        continue;
      }
      const result = spawnSync(locator, [command], {
        cwd: this.root,
        encoding: "utf8",
        timeout: 2500,
        shell: false,
      });
      const located = process.platform === "win32"
        ? pickWindowsExecutable(result.stdout)
        : (String(result.stdout || "").split(/\r?\n/).map((item) => item.trim()).find(Boolean) || "");
      locations[command] = result.status === 0 ? located : "";
      available[command] = Boolean(locations[command]);
    }

    const probe = (command, args, timeout = 5000) => {
      const located = locations[command];
      if (!located) {
        return { installed: false, ok: false, output: "", path: "" };
      }

      const ext = process.platform === "win32" ? path.extname(located).toLowerCase() : "";
      let executable = located;
      let executableArgs = args;
      let windowsVerbatimArguments = false;
      if (ext === ".cmd" || ext === ".bat") {
        executable = process.env.ComSpec || "cmd.exe";
        executableArgs = windowsBatchProbeArgs(located, args);
        if (!executableArgs) return { installed: false, ok: false, output: "", path: located };
        windowsVerbatimArguments = true;
      } else if (ext === ".ps1") {
        executable = "powershell.exe";
        executableArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", located, ...args];
      }
      const result = spawnSync(executable, executableArgs, {
        cwd: this.root,
        encoding: "utf8",
        timeout,
        shell: false,
        windowsVerbatimArguments,
        env: process.env,
      });
      const output = String(result.stdout || result.stderr || "")
        .trim()
        .split(/\r?\n/)
        .slice(0, 3)
        .join(" ");
      const ok = result.status === 0 && !result.error;
      return {
        installed: ok,
        ok,
        output: output.slice(0, 300),
        path: located,
      };
    };

    const codexVersion = probe("codex", ["--version"], 3000);
    const codexAuth = probe("codex", ["login", "status"], 12000);
    const cursorVersion = probe("agent", ["--version"], 3000);
    const cursorAuth = probe("agent", ["status"], 5000);
    const vscodeVersion = probe("code", ["--version"], 3000);

    const payload = {
      platform: process.platform,
      workspace_root: this.root,
      commands: available,
      command_paths: locations,
      executors: {
        workspace_mcp: true,
        vscode_cli: Boolean(available.code),
        vscode_agent_host: Boolean(available.code),
        cursor_editor_cli: Boolean(available.cursor),
        cursor_agent_cli: Boolean(available.agent),
        codex_cli: Boolean(available.codex),
      },
      executor_readiness: {
        codex: {
          installed: codexVersion.installed,
          version: codexVersion.output,
          path: codexVersion.path,
          authenticated: codexAuth.ok,
          headless_ready: codexVersion.installed && codexAuth.ok,
        },
        cursor: {
          installed: cursorVersion.installed,
          version: cursorVersion.output,
          path: cursorVersion.path,
          authenticated: cursorAuth.ok,
          headless_ready: cursorVersion.installed && cursorAuth.ok,
        },
        vscode: {
          installed: vscodeVersion.installed,
          version: vscodeVersion.output,
          path: vscodeVersion.path,
          interactive_only: true,
          headless_ready: false,
        },
      },
    };

    this.audit({
      tool: "runtime.capabilities",
      risk: "L0",
      platform: payload.platform,
      executors: payload.executors,
      readiness: {
        codex: payload.executor_readiness.codex.headless_ready,
        cursor: payload.executor_readiness.cursor.headless_ready,
        vscode: payload.executor_readiness.vscode.installed,
      },
    });
    return payload;
  }

  _findCommand(candidates = []) {
    const locator = process.platform === "win32" ? "where.exe" : "which";
    for (const candidate of candidates) {
      const result = spawnSync(locator, [candidate], {
        cwd: this.root,
        encoding: "utf8",
        timeout: 2500,
      });
      if (result.status === 0) return candidate;
    }
    return "";
  }

  _findWorkingPython() {
    const locator = process.platform === "win32" ? "where.exe" : "which";
    for (const candidate of ["python", "py", "python3"]) {
      const located = spawnSync(locator, [candidate], {
        cwd: this.root,
        encoding: "utf8",
        timeout: 2500,
      });
      if (located.status !== 0) continue;
      const paths = String(located.stdout || "")
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean);
      for (const command of paths.length ? paths : [candidate]) {
        const probe = spawnSync(command, ["--version"], {
          cwd: this.root,
          encoding: "utf8",
          timeout: 5000,
          shell: false,
          maxBuffer: 256 * 1024,
        });
        if (!probe.error && probe.status === 0) return command;
      }
    }
    return "";
  }

  runTest({ runner = "pytest", target = "tests", projectDir = "", timeoutSec = 60 } = {}) {
    const safeRunner = String(runner || "pytest").trim().toLowerCase();
    const safeTimeoutMs = Math.max(
      5_000,
      Math.min(Number(timeoutSec || 60) * 1000, 120_000),
    );
    const maxOutput = 60_000;
    const normalizedProjectDir = String(projectDir || "").trim().replace(/\\/g, "/");
    const lexicalProjectRoot = normalizedProjectDir ? this.resolve(normalizedProjectDir) : this.root;
    if (!fs.existsSync(lexicalProjectRoot) || !fs.statSync(lexicalProjectRoot).isDirectory()) {
      throw Object.assign(new Error("test_project_missing"), { code: "test_project_missing" });
    }

    const workspaceReal = fs.realpathSync(this.root);
    const projectRoot = fs.realpathSync(lexicalProjectRoot);
    const projectFromWorkspace = path.relative(workspaceReal, projectRoot);
    if (projectFromWorkspace.startsWith("..") || path.isAbsolute(projectFromWorkspace)) {
      throw Object.assign(new Error("test_project_outside_workspace"), {
        code: "test_project_outside_workspace",
      });
    }

    const assertRealInProject = (candidate, code) => {
      const real = fs.realpathSync(candidate);
      const rel = path.relative(projectRoot, real);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw Object.assign(new Error(code), { code });
      }
      return { real, rel: rel.replace(/\\/g, "/") };
    };

    const testEnv = {};
    for (const key of [
      "PATH",
      "Path",
      "PATHEXT",
      "SystemRoot",
      "WINDIR",
      "ComSpec",
      "TEMP",
      "TMP",
      "HOME",
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "NODE_PATH",
    ]) {
      if (process.env[key]) testEnv[key] = process.env[key];
    }
    testEnv.CI = "1";
    testEnv.PYTHONUNBUFFERED = "1";

    let command = "";
    let args = [];
    let normalizedTarget = String(target || "").trim().replace(/\\/g, "/");

    if (safeRunner === "static_smoke") {
      normalizedTarget = normalizedTarget || "index.html";
      const entryPath = path.resolve(projectRoot, normalizedTarget);
      if (!fs.existsSync(entryPath)) {
        throw Object.assign(new Error("static_smoke_entry_missing"), {
          code: "static_smoke_entry_missing",
        });
      }
      assertRealInProject(entryPath, "static_smoke_target_outside_project");
      const node = this._findCommand(["node"]);
      if (!node) {
        throw Object.assign(new Error("node_unavailable"), { code: "node_unavailable" });
      }
      const jsFiles = fs
        .readdirSync(projectRoot, { withFileTypes: true })
        .filter((item) => item.isFile() && item.name.endsWith(".js"))
        .map((item) => item.name)
        .slice(0, 50);
      const started = Date.now();
      const checks = [];
      let ok = true;
      for (const jsFile of jsFiles) {
        const jsPath = path.join(projectRoot, jsFile);
        assertRealInProject(jsPath, "static_smoke_target_outside_project");
        const result = spawnSync(node, ["--check", jsFile], {
          cwd: projectRoot,
          encoding: "utf8",
          timeout: safeTimeoutMs,
          shell: false,
          env: testEnv,
          maxBuffer: 2 * 1024 * 1024,
        });
        const passed = !result.error && result.status === 0;
        ok = ok && passed;
        checks.push({
          file: jsFile,
          ok: passed,
          stderr: String(result.stderr || "").slice(-4000),
        });
        if (!passed) break;
      }
      const durationMs = Date.now() - started;
      const stdoutRaw = JSON.stringify({ entry: normalizedTarget, js_checks: checks }, null, 2);
      const row = this.audit({
        tool: "runtime.run_test",
        risk: "L1",
        runner: safeRunner,
        project_dir: normalizedProjectDir,
        target: normalizedTarget,
        ok,
        exit_code: ok ? 0 : 1,
        timed_out: false,
        duration_ms: durationMs,
      });
      return {
        ok,
        runner: safeRunner,
        project_dir: normalizedProjectDir,
        target: normalizedTarget,
        command: node,
        args: ["--check", "<top-level-js-files>"],
        exit_code: ok ? 0 : 1,
        timed_out: false,
        duration_ms: durationMs,
        stdout: stdoutRaw.slice(-maxOutput),
        stderr: "",
        truncated: stdoutRaw.length > maxOutput,
        error: "",
        audit: row,
      };
    }

    if (safeRunner === "pytest") {
      normalizedTarget = normalizedTarget || "tests";
      const targetPath = path.resolve(projectRoot, normalizedTarget);
      if (!fs.existsSync(targetPath)) {
        throw Object.assign(new Error("test_target_missing"), { code: "test_target_missing" });
      }
      const targetInfo = assertRealInProject(targetPath, "test_target_outside_tests");
      if (!(targetInfo.rel === "tests" || targetInfo.rel.startsWith("tests/"))) {
        throw Object.assign(new Error("test_target_outside_tests"), {
          code: "test_target_outside_tests",
        });
      }
      command = this._findCommand(["python", "py", "python3"]);
      if (!command) {
        throw Object.assign(new Error("python_unavailable"), { code: "python_unavailable" });
      }
      args = ["-m", "pytest", "-q", "--maxfail=1", targetInfo.rel];
      normalizedTarget = targetInfo.rel;
    } else if (safeRunner === "python_script") {
      normalizedTarget = normalizedTarget || "tests";
      const targetPath = path.resolve(projectRoot, normalizedTarget);
      if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
        throw Object.assign(new Error("test_target_missing"), { code: "test_target_missing" });
      }
      const targetInfo = assertRealInProject(targetPath, "test_target_outside_tests");
      if (!(targetInfo.rel === "tests" || targetInfo.rel.startsWith("tests/"))) {
        throw Object.assign(new Error("test_target_outside_tests"), {
          code: "test_target_outside_tests",
        });
      }
      if (!targetInfo.rel.toLowerCase().endsWith(".py")) {
        throw Object.assign(new Error("python_script_target_denied"), {
          code: "python_script_target_denied",
        });
      }
      command = this._findWorkingPython();
      if (!command) {
        throw Object.assign(new Error("python_unavailable"), { code: "python_unavailable" });
      }
      args = [targetInfo.rel];
      normalizedTarget = targetInfo.rel;
    } else if (safeRunner === "node_e2e") {
      if (!/^services\/[A-Za-z0-9_.-]+\/src\/e2e\.js$/.test(normalizedTarget)) {
        throw Object.assign(new Error("node_e2e_target_denied"), { code: "node_e2e_target_denied" });
      }
      const targetPath = path.resolve(projectRoot, normalizedTarget);
      if (!fs.existsSync(targetPath)) {
        throw Object.assign(new Error("test_target_missing"), { code: "test_target_missing" });
      }
      const targetInfo = assertRealInProject(targetPath, "node_e2e_target_outside_project");
      command = this._findCommand(["node"]);
      if (!command) {
        throw Object.assign(new Error("node_unavailable"), { code: "node_unavailable" });
      }
      args = [targetInfo.rel];
      normalizedTarget = targetInfo.rel;
    } else if (safeRunner === "node_test") {
      normalizedTarget = normalizedTarget || "tests";
      const targetPath = path.resolve(projectRoot, normalizedTarget);
      if (!fs.existsSync(targetPath)) {
        throw Object.assign(new Error("test_target_missing"), { code: "test_target_missing" });
      }
      const targetInfo = assertRealInProject(targetPath, "node_test_target_outside_project");
      if (!(targetInfo.rel === "tests" || targetInfo.rel.startsWith("tests/"))) {
        throw Object.assign(new Error("node_test_target_denied"), { code: "node_test_target_denied" });
      }
      command = this._findCommand(["node"]);
      if (!command) {
        throw Object.assign(new Error("node_unavailable"), { code: "node_unavailable" });
      }

      const testFiles = [];
      const collect = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (testFiles.length >= 200) break;
          const candidate = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            collect(candidate);
            continue;
          }
          if (!entry.isFile() || !/\.test\.(?:c|m)?js$/i.test(entry.name)) continue;
          const info = assertRealInProject(candidate, "node_test_target_outside_project");
          testFiles.push(info.rel);
        }
      };

      if (fs.statSync(targetPath).isDirectory()) {
        collect(targetPath);
      } else if (/\.test\.(?:c|m)?js$/i.test(path.basename(targetPath))) {
        testFiles.push(targetInfo.rel);
      } else {
        throw Object.assign(new Error("node_test_target_denied"), {
          code: "node_test_target_denied",
        });
      }

      if (testFiles.length === 0) {
        throw Object.assign(new Error("node_test_files_missing"), {
          code: "node_test_files_missing",
        });
      }
      args = ["--test", ...testFiles];
      normalizedTarget = targetInfo.rel;
    } else {
      throw Object.assign(new Error("test_runner_denied"), { code: "test_runner_denied" });
    }

    const started = Date.now();
    const result = spawnSync(command, args, {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: safeTimeoutMs,
      shell: false,
      env: testEnv,
      maxBuffer: 2 * 1024 * 1024,
    });
    const durationMs = Date.now() - started;
    const stdoutRaw = String(result.stdout || "");
    const stderrRaw = String(result.stderr || "");
    const stdout = stdoutRaw.slice(-maxOutput);
    const stderr = stderrRaw.slice(-maxOutput);
    const timedOut = Boolean(
      result.error &&
        (result.error.code === "ETIMEDOUT" ||
          result.error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    );
    const exitCode = Number.isInteger(result.status) ? result.status : null;
    const ok = !result.error && exitCode === 0;

    const row = this.audit({
      tool: "runtime.run_test",
      risk: "L1",
      runner: safeRunner,
      project_dir: normalizedProjectDir,
      target: normalizedTarget,
      ok,
      exit_code: exitCode,
      timed_out: timedOut,
      duration_ms: durationMs,
    });

    return {
      ok,
      runner: safeRunner,
      project_dir: normalizedProjectDir,
      target: normalizedTarget,
      command,
      args,
      exit_code: exitCode,
      timed_out: timedOut,
      duration_ms: durationMs,
      stdout,
      stderr,
      truncated: stdoutRaw.length > maxOutput || stderrRaw.length > maxOutput,
      error: result.error ? String(result.error.message || result.error) : "",
      audit: row,
    };
  }

  async trevorWebSearch({ query, limit = 5 } = {}) {
    const safeQuery = String(query || "").trim();
    if (!safeQuery) {
      throw Object.assign(new Error("query_required"), { code: "query_required" });
    }
    const safeLimit = Math.max(1, Math.min(Number(limit) || 5, 10));
    const baseUrl = String(
      process.env.TREVOR_BASE_URL || "http://127.0.0.1:5001"
    ).replace(/\/+$/, "");
    const token = String(process.env.TREVOR_API_TOKEN || "").trim();
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let response;
    try {
      response = await fetch(`${baseUrl}/api/trevor/search`, {
        method: "POST",
        headers,
        body: JSON.stringify({ query: safeQuery, limit: safeLimit }),
        signal: controller.signal,
      });
    } catch (error) {
      const err = Object.assign(
        new Error(error?.name === "AbortError" ? "trevor_search_timeout" : "trevor_search_unavailable"),
        { code: error?.name === "AbortError" ? "trevor_search_timeout" : "trevor_search_unavailable" }
      );
      throw err;
    } finally {
      clearTimeout(timer);
    }

    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }
    if (!response.ok || payload?.ok === false) {
      throw Object.assign(
        new Error(String(payload?.error || `trevor_search_http_${response.status}`)),
        { code: String(payload?.error || "trevor_search_failed") }
      );
    }
    const results = Array.isArray(payload.results) ? payload.results.slice(0, safeLimit) : [];
    this.audit({
      tool: "trevor.web_search",
      risk: "L1",
      query_hash: sha256(safeQuery),
      result_count: results.length,
      source: String(payload.source || ""),
    });
    return {
      ok: true,
      query: String(payload.query || safeQuery),
      source: String(payload.source || "trevor"),
      redaction_count: Number(payload.redaction_count || 0),
      results,
    };
  }

  async move({ from, to, approval }) {
    const level = riskForTool("workspace.move");
    const src = this.resolve(from);
    const dst = this.resolve(to);
    this.assertMutableTarget(src);
    this.assertMutableTarget(dst);
    if (fs.existsSync(dst)) throw Object.assign(new Error("destination_exists"), { code: "destination_exists" });
    const action_id = crypto.randomUUID();
    const source = this.rel(src), destination = this.rel(dst);
    const source_identity = await workspaceSourceIdentity(this.root, src);
    const diff_hash = sha256(JSON.stringify({ operation: "move", source, destination, source_identity }));
    const approved = this._approvalOrAuto(level, { action_id, diff_hash, approval });
    this.assertBoundApproval(level, approved, diff_hash);
    if (!this.autoApprove) this.consumeProposal(approved, { operation: "move", source, destination, source_identity, diff_hash });
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.rename(src, dst);
    const row = this.audit({
      tool: "workspace.move",
      risk: level,
      from: this.rel(src),
      to: this.rel(dst),
      action_id: approved.action_id,
      diff_hash,
    });
    return { from: this.rel(src), to: this.rel(dst), action_id: approved.action_id, audit: row };
  }

  async trash({ path: rel, approval }) {
    const level = riskForTool("workspace.trash");
    const src = this.resolve(rel);
    this.assertMutableTarget(src);
    const action_id = crypto.randomUUID();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const trashTarget = path.join(this.trashDir, `${stamp}__${path.basename(src)}`);
    const dest = this.isolateState ? checkedWorkspacePath(this.root, trashTarget, { allowMissing: true }) : trashTarget;
    if (fs.existsSync(dest)) throw Object.assign(new Error("destination_exists"), { code: "destination_exists" });
    // Bind approval to the requested operation, independent of the timestamp
    // used to allocate the actual trash filename.
    const source = this.rel(src), destination = null;
    const source_identity = await workspaceSourceIdentity(this.root, src);
    const diff_hash = sha256(JSON.stringify({ operation: "trash", source, destination, source_identity }));
    const approved = this._approvalOrAuto(level, { action_id, diff_hash, approval });
    this.assertBoundApproval(level, approved, diff_hash);
    if (!this.autoApprove) this.consumeProposal(approved, { operation: "trash", source, destination, source_identity, diff_hash });
    await fsp.rename(src, dest);
    const row = this.audit({
      tool: "workspace.trash",
      risk: level,
      from: this.rel(src),
      trash_path: dest,
      action_id: approved.action_id,
      diff_hash,
    });
    return { from: this.rel(src), trash_path: dest, action_id: approved.action_id, audit: row };
  }

}

export const TOOL_DEFS = [
  {
    name: "workspace.list",
    description: "List entries under vault workspace (scoped).",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string" },
        maxEntries: { type: "number" },
      },
    },
  },
  {
    name: "workspace.search",
    description: "Search text under vault workspace.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        dir: { type: "string" },
        maxHits: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "workspace.read",
    description: "Read a UTF-8 file under vault workspace.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "workspace.propose_patch",
    description: "Generate a diff/hash proposal without writing. Use before workspace.patch.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "workspace.propose_operation",
    description: "Propose a move or trash operation for one-time review.",
    inputSchema: {
      type: "object",
      properties: {
        operation: { type: "string", enum: ["move", "trash"] },
        from: { type: "string" }, to: { type: "string" }, path: { type: "string" },
      },
      required: ["operation"],
    },
  },
  {
    name: "runtime.capabilities",
    description: "Inspect which local editor/agent CLIs are available without executing them.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "runtime.run_test",
    description: "Run a bounded repository test only. Supports pytest, standard-library Python test scripts, service-owned node E2E, fixed node --test, and static smoke checks with sanitized test environments; no repository-controlled shell scripts.",
    inputSchema: {
      type: "object",
      properties: {
        runner: { type: "string", enum: ["pytest", "python_script", "node_e2e", "node_test", "static_smoke"] },
        target: { type: "string" },
        projectDir: { type: "string" },
        timeoutSec: { type: "number" },
      },
    },
  },
  {
    name: "trevor.web_search",
    description: "Search the web through Trevor's privacy-sanitized local search adapter. Prefer official sources for tool discovery.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "workspace.create",
    description: "Create a new file. L1+ may need approval.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        approval: { type: "object" },
      },
      required: ["path"],
    },
  },
  {
    name: "workspace.patch",
    description: "Replace file content with approval + diff_hash.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        approval: { type: "object" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "workspace.move",
    description: "Move/rename within workspace.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        approval: { type: "object" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "workspace.trash",
    description: "Soft-delete into .mcp-trash (no permanent delete).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        approval: { type: "object" },
      },
      required: ["path"],
    },
  },
];

export async function dispatch(ws, name, args = {}) {
  switch (name) {
    case "workspace.list":
      return ws.list(args);
    case "workspace.search":
      return ws.search(args);
    case "workspace.read":
      return ws.read(args);
    case "workspace.propose_patch":
      return ws.proposePatch(args);
    case "workspace.propose_operation":
      return ws.proposeOperation(args);
    case "runtime.capabilities":
      return ws.runtimeCapabilities(args);
    case "runtime.run_test":
      return ws.runTest(args);
    case "trevor.web_search":
      return ws.trevorWebSearch(args);
    case "workspace.create":
      return ws.create(args);
    case "workspace.patch":
      return ws.patch(args);
    case "workspace.move":
      return ws.move(args);
    case "workspace.trash":
      return ws.trash(args);
    default:
      throw Object.assign(new Error("unknown_tool"), { code: "unknown_tool", name });
  }
}
