import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { VaultWorkspace } from "./workspace.js";

test("workspace rejects links and storage outside its root", async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "vault-boundary-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const root = path.join(fixture, "root");
  const outside = path.join(fixture, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "inside.md"), "marker inside");
  fs.writeFileSync(path.join(outside, "outside.md"), "marker outside");
  const options = {
    workspaceRoot: root,
    auditDir: path.join(root, "audit"),
    trashDir: path.join(root, "trash"),
  };
  assert.throws(() => new VaultWorkspace({ ...options, auditDir: outside }),
    { code: "path_outside_workspace" });
  assert.throws(() => new VaultWorkspace({ ...options, trashDir: outside }),
    { code: "path_outside_workspace" });
  fs.symlinkSync(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  const ws = new VaultWorkspace(options);
  assert.equal((await ws.read({ path: "inside.md" })).content, "marker inside");
  await assert.rejects(ws.read({ path: "linked/outside.md" }), { code: "path_link_denied" });
  assert.throws(() => ws.resolve("linked/new.md"), { code: "path_link_denied" });
  const hits = (await ws.search({ query: "marker" })).hits;
  assert.deepEqual(hits.map((hit) => hit.path), ["inside.md"]);
  assert.equal(fs.existsSync(path.join(outside, "new.md")), false);
  fs.symlinkSync(outside, path.join(root, "audit-link"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => new VaultWorkspace({ ...options, auditDir: path.join(root, "audit-link") }),
    { code: "path_link_denied" });
});

test("stdio initialization, listing and scoped read", { timeout: 15000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-protocol-"));
  fs.writeFileSync(path.join(root, "sample.md"), "scoped fixture");
  const server = fileURLToPath(new URL("./server.js", import.meta.url));
  const child = spawn(process.execPath, [server], {
    env: { ...process.env, VAULT_WORKSPACE_ROOT: root,
      MCP_AUDIT_DIR: path.join(root, "audit"), MCP_TRASH_DIR: path.join(root, "trash"),
      MCP_AUTO_APPROVE: "0", MCP_FRAMING: "newline", MCP_HOST_ID: "isolated-test" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { child.kill(); fs.rmSync(root, { recursive: true, force: true }); });
  const lines = readline.createInterface({ input: child.stdout });
  const responses = new Map();
  const complete = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      if (responses.size < 4) reject(new Error("server_exited_" + code));
    });
    lines.on("line", (line) => {
      try {
        const response = JSON.parse(line);
        responses.set(response.id, response);
        if (responses.size === 4) resolve();
      } catch (err) { reject(err); }
    });
  });
  const requests = [
    { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "workspace_read", arguments: { path: "sample.md" } } },
    { id: 4, method: "tools/call", params: { name: "workspace_read", arguments: { path: "../outside.md" } } },
  ];
  child.stderr.resume();
  for (const request of requests) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n");
  await complete;
  assert.equal(responses.get(1).result.serverInfo.name, "vault-workspace-mcp");
  assert.ok(responses.get(2).result.tools.some((tool) => tool.name === "workspace_read"));
  assert.equal(JSON.parse(responses.get(3).result.content[0].text).content, "scoped fixture");
  assert.equal(responses.get(4).result.isError, true);
});
