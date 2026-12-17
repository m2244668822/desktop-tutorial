import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { checkedWorkspacePath, readWorkspaceFile, patchWorkspaceFile, createWorkspaceFile, appendWorkspaceRecord } from "../src/path_containment.js";
import { VaultWorkspace } from "../src/workspace.js";

test("read rejects a path replaced after its handle is opened", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-read-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target.md");
  fs.writeFileSync(target, "original");
  const open = fs.promises.open.bind(fs.promises);
  t.mock.method(fs.promises, "open", async (...args) => {
    const handle = await open(...args);
    fs.renameSync(target, path.join(root, "old.md"));
    fs.writeFileSync(target, "replacement");
    return handle;
  });
  await assert.rejects(() => readWorkspaceFile(root, target), /workspace_open_identity_mismatch/);
});

test("audit append rejects a substituted file handle without writing", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-audit-race-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "workspace");
  fs.mkdirSync(root);
  const audit = path.join(root, "audit.jsonl");
  const outside = path.join(temp, "outside.txt");
  fs.writeFileSync(audit, "audit\n");
  fs.writeFileSync(outside, "outside");
  const open = fs.openSync.bind(fs);
  t.mock.method(fs, "openSync", (_target, flags) => open(outside, flags));
  assert.throws(() => appendWorkspaceRecord(root, audit, "record\n"), /workspace_open_identity_mismatch/);
  assert.equal(fs.readFileSync(outside, "utf8"), "outside");
  assert.equal(fs.readFileSync(audit, "utf8"), "audit\n");
});

test("audit appends through the verified handle", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-audit-append-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const audit = path.join(root, "audit.jsonl");
  appendWorkspaceRecord(root, audit, "first\n");
  appendWorkspaceRecord(root, audit, "second\n");
  assert.equal(fs.readFileSync(audit, "utf8"), "first\nsecond\n");
});

test("patch rejects changed content and writes through the verified handle", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-patch-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target.md");
  const hash = value => crypto.createHash("sha256").update(value).digest("hex");
  fs.writeFileSync(target, "original");
  await assert.rejects(() => patchWorkspaceFile(root, target, hash("stale"), "new", hash), /workspace_file_changed/);
  assert.equal(fs.readFileSync(target, "utf8"), "original");
  await patchWorkspaceFile(root, target, hash("original"), "短", hash);
  assert.equal(fs.readFileSync(target, "utf8"), "短");
});

test("create uses exclusive open and rejects an existing file", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-create-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "new.md");
  await createWorkspaceFile(root, target, "first");
  await assert.rejects(() => createWorkspaceFile(root, target, "second"), { code: "EEXIST" });
  assert.equal(fs.readFileSync(target, "utf8"), "first");
});

test("L1 create without an approval returns a successful audited result", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-create-result-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = new VaultWorkspace({ workspaceRoot: root, auditDir: path.join(root, "audit"),
    trashDir: path.join(root, "trash"), isolateState: true });
  const result = await ws.create({ path: "new/file.md", content: "hello" });
  assert.equal(result.path, "new/file.md");
  assert.equal(result.audit.approval, null);
  assert.equal(fs.readFileSync(path.join(root, "new", "file.md"), "utf8"), "hello");
});

test("server requires an explicit absolute workspace root before starting", () => {
  const server = fileURLToPath(new URL("../src/server.js", import.meta.url));
  for (const root of [undefined, "relative-workspace"]) {
    const env = { ...process.env };
    delete env.VAULT_WORKSPACE_ROOT;
    if (root !== undefined) env.VAULT_WORKSPACE_ROOT = root;
    const result = spawnSync(process.execPath, [server], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /vault_workspace_root_required_absolute/);
    assert.equal(result.stdout, "");
  }
});

test("protocol audit separates declared host identity and tool outcome", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-protocol-audit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "fixture.md"), "fixture");
  const server = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "workspace_read", arguments: { path: "fixture.md" } } },
  ];
  const result = spawnSync(process.execPath, [server], {
    input: requests.map(value => JSON.stringify(value)).join("\n") + "\n",
    env: { ...process.env, VAULT_WORKSPACE_ROOT: root, MCP_AUTO_APPROVE: "0", MCP_HOST_ID: "codex",
      MCP_AUDIT_DIR: path.join(root, "audit"), MCP_TRASH_DIR: path.join(root, "trash") },
    encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const rows = fs.readFileSync(path.join(root, "audit", "mcp-audit.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const protocol = rows.filter(row => row.kind === "mcp_protocol");
  assert.deepEqual(protocol.map(row => [row.protocol_method, row.outcome]), [
    ["initialize", "success"], ["tools/list", "success"], ["tools/call", "attempt"], ["tools/call", "success"],
  ]);
  assert.ok(protocol.every(row => row.host_id === "codex" && row.host_identity_source === "launcher_declared"));
  assert.ok(protocol.every(row => row.workspace_root === fs.realpathSync(root) && row.process_id > 0));
  assert.equal(new Set(protocol.map(row => row.process_id)).size, 1);
  assert.ok(protocol.every(row => row.runtime_provenance && Object.hasOwn(row.runtime_provenance, "commit")));
  assert.ok(protocol.every(row => ["clean", "dirty", "unknown"].includes(row.runtime_provenance.worktree)));
  assert.equal(new Set(protocol.map(row => JSON.stringify(row.runtime_provenance))).size, 1);
  assert.equal(new Set(protocol.map(row => row.session_id)).size, 1);
});

test("stdio preserves fragmented UTF-8 and header text inside JSON", { timeout: 10000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-framing-test-"));
  const server = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const child = spawn(process.execPath, [server], {
    env: { ...process.env, VAULT_WORKSPACE_ROOT: root, MCP_AUTO_APPROVE: "0",
      MCP_AUDIT_DIR: path.join(root, "audit"), MCP_TRASH_DIR: path.join(root, "trash") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  let output = "";
  const received = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", code => reject(new Error(`server exited: ${code}`)));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      output += chunk;
      const lines = output.split("\n");
      if (lines.length >= 4) resolve(lines.slice(0, 3).map(line => JSON.parse(line)));
    });
  });
  const first = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "中文 Content-Length:", method: "ping" }) + "\n");
  const split = first.indexOf(Buffer.from("中")) + 1;
  child.stdin.write(first.subarray(0, split));
  await new Promise(resolve => setTimeout(resolve, 20));
  child.stdin.write(first.subarray(split));
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "測試", method: "ping" }));
  const framed = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  child.stdin.write(framed.subarray(0, 7));
  await new Promise(resolve => setTimeout(resolve, 20));
  child.stdin.write(Buffer.concat([framed.subarray(7), Buffer.from('{"jsonrpc":"2.0","id":3,"method":"ping"}\n')]));
  const replies = await received;
  assert.deepEqual(replies.map(reply => reply.id), ["中文 Content-Length:", "測試", 3]);
});

test("invalid JSON-RPC frames do not terminate the server", { timeout: 10000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-rpc-test-"));
  const server = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const child = spawn(process.execPath, [server], {
    env: { ...process.env, VAULT_WORKSPACE_ROOT: root, MCP_AUTO_APPROVE: "0",
      MCP_AUDIT_DIR: path.join(root, "audit"), MCP_TRASH_DIR: path.join(root, "trash") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const replies = new Promise((resolve, reject) => {
    let output = "";
    child.on("error", reject);
    child.on("exit", code => reject(new Error(`server exited: ${code}`)));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      output += chunk;
      const lines = output.split("\n");
      if (lines.length >= 6) resolve(lines.slice(0, 5).map(line => JSON.parse(line)));
    });
  });
  child.stdin.write('null\n{bad\n[]\n[null,{"jsonrpc":"2.0","id":2,"method":"ping"}]\n{"jsonrpc":"2.0","method":"tools/call","params":{"name":"workspace_create","arguments":{"path":"unexpected.md","content":"bad"}}}\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n');
  const messages = await replies;
  const batch = messages.find(Array.isArray);
  const ping = messages.find(message => message.id === 3);
  assert.equal(messages.filter(message => message.error?.code === -32600).length, 2);
  assert.equal(messages.filter(message => message.error?.code === -32700).length, 1);
  assert.equal(batch[0].error.code, -32600);
  assert.equal(batch[1].id, 2);
  assert.equal(ping.id, 3);
  assert.equal(fs.existsSync(path.join(root, "unexpected.md")), false);
});

test("isolated workspace denies outside paths, junctions and state", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-path-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "workspace"), outside = path.join(temp, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "allowed.md"), "allowed");
  fs.writeFileSync(path.join(outside, "outside.md"), "outside");
  fs.symlinkSync(outside, path.join(root, "junction"), process.platform === "win32" ? "junction" : "dir");
  fs.linkSync(path.join(outside, "outside.md"), path.join(root, "hardlink.md"));
  const options = { workspaceRoot: root, auditDir: path.join(root, "audit"),
    trashDir: path.join(root, "trash"), isolateState: true };
  const workspace = new VaultWorkspace(options);
  assert.equal((await workspace.read({ path: "allowed.md" })).content, "allowed");
  await assert.rejects(() => workspace.read({ path: "audit/mcp-audit.jsonl" }), /workspace_state_access_denied/);
  await assert.rejects(() => workspace.read({ path: ".git/config" }), /path_denied_by_policy/);
  await assert.rejects(() => workspace.read({ path: ".env" }), /path_denied_by_policy/);
  assert.throws(() => workspace.assertMutableTarget(root), /workspace_state_access_denied/);
  assert.deepEqual((await workspace.list()).entries.map(entry => entry.name), ["allowed.md"]);
  await assert.rejects(() => workspace.read({ path: "junction/outside.md" }), /path_link_denied/);
  await assert.rejects(() => workspace.read({ path: "hardlink.md" }), /path_hardlink_denied/);
  await assert.rejects(() => workspace.read({ path: "allowed.md:stream" }), /path_stream_denied/);
  assert.throws(() => checkedWorkspacePath(root, outside), /path_outside_workspace/);
  assert.throws(() => new VaultWorkspace({ ...options, auditDir: path.join(outside, "audit") }));
  assert.throws(() => new VaultWorkspace({ ...options, trashDir: path.join(root, "junction", "trash") }), /path_link_denied/);
  assert.throws(() => new VaultWorkspace({ ...options, trashDir: path.join(root, "audit", "trash") }), /state_directories_overlap/);
  const hits = await workspace.search({ query: "outside" });
  assert.equal(hits.hits.length, 0);
});

test("missing create paths remain inside the workspace", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-path-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(checkedWorkspacePath(root, "new/sub/file.md", { allowMissing: true }), path.join(fs.realpathSync(root), "new", "sub", "file.md"));
  assert.throws(() => checkedWorkspacePath(root, "../outside", { allowMissing: true }));
});

test("move and trash reject approval for a different operation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-approval-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "source.md"), "source");
  const ws = new VaultWorkspace({ workspaceRoot: root, auditDir: path.join(root, "audit"),
    trashDir: path.join(root, "trash"), isolateState: true });
  const approval = { approved: true, action_id: "review-1", diff_hash: "0".repeat(64) };
  await assert.rejects(() => ws.move({ from: "source.md", to: "dest.md", approval }), /diff_hash_mismatch/);
  await assert.rejects(() => ws.trash({ path: "source.md", approval }), /diff_hash_mismatch/);
  const move = await ws.proposeOperation({ operation: "move", from: "source.md", to: "dest.md" });
  const moveApproval = { approved: true, action_id: move.action_id, diff_hash: move.diff_hash };
  await assert.rejects(() => ws.move({ from: "source.md", to: "other.md", approval: moveApproval }), /diff_hash_mismatch/);
  fs.writeFileSync(path.join(root, "source.md"), "changed");
  await assert.rejects(() => ws.move({ from: "source.md", to: "dest.md", approval: moveApproval }), /diff_hash_mismatch/);
  assert.equal(fs.readFileSync(path.join(root, "source.md"), "utf8"), "changed");
  const refreshed = await ws.proposeOperation({ operation: "move", from: "source.md", to: "dest.md" });
  const refreshedApproval = { approved: true, action_id: refreshed.action_id, diff_hash: refreshed.diff_hash };
  await ws.move({ from: "source.md", to: "dest.md", approval: refreshedApproval });
  await assert.rejects(() => ws.move({ from: "source.md", to: "dest.md", approval: moveApproval }));
  const trash = await ws.proposeOperation({ operation: "trash", path: "dest.md" });
  await assert.rejects(() => ws.trash({ path: "dest.md", approval: { approved: true,
    action_id: refreshed.action_id, diff_hash: trash.diff_hash } }), /operation_proposal_missing_or_stale/);
  await ws.trash({ path: "dest.md", approval: { approved: true, action_id: trash.action_id, diff_hash: trash.diff_hash } });
  await assert.rejects(() => ws.trash({ path: "dest.md", approval: { approved: true, action_id: trash.action_id, diff_hash: trash.diff_hash } }));
  assert.equal(fs.existsSync(path.join(root, "dest.md")), false);
});

test("operation proposal is exposed through MCP and rejects invented approval", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-operation-protocol-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "source.md"), "source");
  const server = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const calls = [
    ["initialize", {}], ["tools/list", {}],
    ["tools/call", { name: "workspace_propose_operation", arguments: { operation: "move", from: "source.md", to: "dest.md" } }],
    ["tools/call", { name: "workspace_move", arguments: { from: "source.md", to: "dest.md",
      approval: { approved: true, action_id: "invented", diff_hash: "0".repeat(64) } } }],
  ];
  const result = spawnSync(process.execPath, [server], {
    env: { ...process.env, VAULT_WORKSPACE_ROOT: root, MCP_AUTO_APPROVE: "0",
      MCP_AUDIT_DIR: path.join(root, "audit"), MCP_TRASH_DIR: path.join(root, "trash") },
    input: calls.map(([method, params], id) => JSON.stringify({ jsonrpc: "2.0", id, method, params })).join("\n") + "\n",
    encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.ok(replies.find(row => row.id === 1).result.tools.some(tool => tool.name === "workspace_propose_operation"));
  assert.notEqual(replies.find(row => row.id === 2).result.isError, true);
  assert.equal(replies.find(row => row.id === 3).result.isError, true);
  assert.equal(fs.readFileSync(path.join(root, "source.md"), "utf8"), "source");
  assert.equal(fs.existsSync(path.join(root, "dest.md")), false);
});

test("patch requires a live proposal for the same unchanged file and consumes it once", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-proposal-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "file.md"), "before");
  const ws = new VaultWorkspace({ workspaceRoot: root, auditDir: path.join(root, "audit"),
    trashDir: path.join(root, "trash"), isolateState: true });
  const proposal = await ws.proposePatch({ path: "file.md", content: "after" });
  const approval = { approved: true, action_id: proposal.action_id, diff_hash: proposal.diff_hash };
  await assert.rejects(() => ws.patch({ path: "file.md", content: "after",
    approval: { ...approval, action_id: "invented" } }), /patch_proposal_missing_or_stale/);
  fs.writeFileSync(path.join(root, "file.md"), "changed");
  await assert.rejects(() => ws.patch({ path: "file.md", content: "after", approval }));
  fs.writeFileSync(path.join(root, "file.md"), "before");
  await ws.patch({ path: "file.md", content: "after", approval });
  await assert.rejects(() => ws.patch({ path: "file.md", content: "after", approval }));
  assert.equal(fs.readFileSync(path.join(root, "file.md"), "utf8"), "after");
});

test("directory move and trash bind nested content and reject linked children", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-tree-approval-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nested = path.join(root, "tree", "nested");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "file.md"), "before");
  const ws = new VaultWorkspace({ workspaceRoot: root, auditDir: path.join(root, "audit"),
    trashDir: path.join(root, "trash"), isolateState: true });
  const move = await ws.proposeOperation({ operation: "move", from: "tree", to: "moved" });
  const trash = await ws.proposeOperation({ operation: "trash", path: "tree" });
  fs.writeFileSync(path.join(nested, "file.md"), "after");
  await assert.rejects(() => ws.move({ from: "tree", to: "moved",
    approval: { approved: true, action_id: move.action_id, diff_hash: move.diff_hash } }), /diff_hash_mismatch/);
  await assert.rejects(() => ws.trash({ path: "tree",
    approval: { approved: true, action_id: trash.action_id, diff_hash: trash.diff_hash } }), /diff_hash_mismatch/);
  const link = path.join(nested, "link");
  fs.symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(() => ws.proposeOperation({ operation: "trash", path: "tree" }), /path_link_denied/);
  fs.unlinkSync(link);
  const fresh = await ws.proposeOperation({ operation: "move", from: "tree", to: "moved" });
  await ws.move({ from: "tree", to: "moved",
    approval: { approved: true, action_id: fresh.action_id, diff_hash: fresh.diff_hash } });
  assert.equal(fs.readFileSync(path.join(root, "moved", "nested", "file.md"), "utf8"), "after");
});


test("search bounds inputs and file reads without logging the query", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-search-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = new VaultWorkspace({ workspaceRoot: root, auditDir: path.join(root, "audit"),
    trashDir: path.join(root, "trash"), isolateState: true });
  fs.writeFileSync(path.join(root, "small.md"), "private-search-marker");
  fs.writeFileSync(path.join(root, "large.md"), "private-search-marker" + "x".repeat(1024 * 1024));
  for (const maxHits of [0, -1, 1.5, 201, NaN, Infinity]) {
    await assert.rejects(() => ws.search({ query: "x", maxHits }), /search_limit_invalid/);
  }
  await assert.rejects(() => ws.search({ query: "x".repeat(513) }), /query_invalid/);
  const result = await ws.search({ query: "private-search-marker" });
  assert.deepEqual(result.hits.map(hit => hit.path), ["small.md"]);
  assert.equal(result.truncated, true);
  const log = fs.readFileSync(path.join(root, "audit", "mcp-audit.jsonl"), "utf8");
  assert.equal(log.includes("private-search-marker"), false);
  const row = JSON.parse(log.trim());
  assert.equal(row.query_sha256, crypto.createHash("sha256").update("private-search-marker").digest("hex"));
});
