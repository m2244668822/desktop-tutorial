import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  agentTimeoutSeconds, createCursorStreamReducer, cursorAgentArgs, cursorResultFields,
  runCursorAgent, superviseCursorAgent,
} from "./cursor_agent_stream.js";

const PROMPT = "You are the selected White Studio headless executor.\nTask contract:\nline one\nline two";
const event = (type, extra = {}) => JSON.stringify({ type, session_id: "s", ...extra });
const assistant = text => event("assistant", { message: { role: "assistant", content: [{ type: "text", text }] } });

test("timeout request is bounded by the ceiling", () => {
  assert.equal(agentTimeoutSeconds("1800"), 1800);
  assert.equal(agentTimeoutSeconds("99999"), 3600);
  assert.equal(agentTimeoutSeconds(undefined), 1200);
  assert.equal(agentTimeoutSeconds("abc"), 1200);
});

test("cursor arguments carry no prompt and request streamed partial output", () => {
  const args = cursorAgentArgs("C:/work");
  assert.deepEqual(args.slice(-4), ["stream-json", "--stream-partial-output", "--sandbox", "enabled"]);
  assert.ok(!args.includes(PROMPT));
});

test("reducer keeps the final result and drops prompt echo, thinking and tool payloads", () => {
  const reducer = createCursorStreamReducer(PROMPT);
  for (const line of [
    event("system", { subtype: "init", apiKeySource: "env" }),
    event("user", { message: { role: "user", content: [{ type: "text", text: PROMPT }] } }),
    event("thinking", { subtype: "delta", text: "PRIVATE_THINKING" }),
    assistant("Looking."),
    event("tool_call", { subtype: "started", call_id: "1", tool_call: { readToolCall: { result: "FILE_BODY" } } }),
    event("tool_call", { subtype: "completed", call_id: "1", tool_call: { readToolCall: { result: "FILE_BODY" } } }),
    assistant("FINAL ANSWER"),
    event("result", { subtype: "success", is_error: false, result: "FINAL ANSWER" }),
  ]) reducer.line(line);
  const summary = reducer.summary();
  assert.equal(summary.complete, true);
  assert.equal(summary.output, "FINAL ANSWER");
  assert.equal(summary.promptDelivery, "verified");
  assert.equal(summary.apiKeySource, "env");
  assert.equal(summary.toolCalls, 1);
  assert.doesNotMatch(summary.output, /PRIVATE_THINKING|FILE_BODY|Task contract/);
});

test("partial deltas are not duplicated by the buffered copy", () => {
  const reducer = createCursorStreamReducer(PROMPT);
  for (const chunk of ["Hello", " world"]) {
    reducer.line(assistant(chunk));
    reducer.line(assistant(chunk));
  }
  assert.equal(reducer.summary().output, "Hello world");
  assert.equal(reducer.summary().complete, false);
});

test("a truncated prompt is reported as a mismatch", () => {
  const reducer = createCursorStreamReducer(PROMPT);
  reducer.line(event("user", { message: { role: "user", content: [{ type: "text", text: PROMPT.split("\n")[0] }] } }));
  assert.equal(reducer.summary().promptDelivery, "mismatch");
});

test("an interrupted stream keeps the assistant text written so far", () => {
  const reducer = createCursorStreamReducer(PROMPT);
  reducer.line(event("system", { subtype: "init", apiKeySource: "file" }));
  reducer.line(assistant("PARTIAL"));
  const summary = reducer.summary();
  assert.equal(summary.output, "PARTIAL");
  assert.equal(summary.complete, false);
});

test("plain stdout from a launcher wrapper is preserved", () => {
  const reducer = createCursorStreamReducer(PROMPT);
  reducer.line("Authentication required. Please run 'agent login'.");
  assert.equal(reducer.summary().output, "Authentication required. Please run 'agent login'.");
});

function fakeAgent(dir, body) {
  const file = path.join(dir, "fake-agent.mjs");
  writeFileSync(file, body);
  return file;
}

test("supervisor delivers a multiline prompt over stdin", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ws-cursor-test-"));
  try {
    const agent = fakeAgent(dir, `
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => { input += chunk; });
      process.stdin.on("end", () => {
        process.stdout.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: input }] } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "LINES=" + input.split("\\n").length }) + "\\n");
      });
    `);
    const run = await superviseCursorAgent({
      command: process.execPath, args: [agent], cwd: dir, prompt: PROMPT, timeoutMs: 20000, env: process.env,
    });
    assert.equal(run.status, 0);
    assert.equal(run.promptDelivery, "verified");
    assert.equal(run.output, "LINES=4");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});

test("a timed-out agent is stopped and its partial output survives", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ws-cursor-timeout-"));
  try {
    const agent = fakeAgent(dir, `
      process.stdin.resume();
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "PARTIAL_BEFORE_KILL" }] } }) + "\\n");
      setInterval(() => {}, 1000);
    `);
    const started = Date.now();
    const run = await superviseCursorAgent({
      command: process.execPath, args: [agent], cwd: dir, prompt: PROMPT, timeoutMs: 3000, env: process.env,
    });
    assert.equal(run.timedOut, true);
    assert.equal(run.status, null);
    assert.equal(run.output, "PARTIAL_BEFORE_KILL");
    assert.ok(Date.now() - started < 20000);
    assert.deepEqual(cursorResultFields(run).slice(0, 2),
      ["- agent_output_state：`partial`", "- agent_timed_out：`true`"]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});

test("a successful exit near the deadline is not rewritten as a timeout", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ws-cursor-late-exit-"));
  const pidFile = path.join(dir, "grandchild.pid");
  try {
    const agent = fakeAgent(dir, `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      process.stdin.resume();
      process.stdin.on("end", () => {
        const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], {
          stdio: ["ignore", "inherit", "inherit"],
          detached: true,
          windowsHide: true,
        });
        holder.unref();
        writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
        process.stdout.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: ${JSON.stringify(PROMPT)} }] } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "DONE_BEFORE_DEADLINE" }) + "\\n");
        process.exit(0);
      });
    `);
    const started = Date.now();
    const run = await superviseCursorAgent({
      command: process.execPath, args: [agent], cwd: dir, prompt: PROMPT, timeoutMs: 1200, env: process.env,
    });
    assert.equal(run.timedOut, false, JSON.stringify(run));
    assert.equal(run.status, 0);
    assert.equal(run.error, "");
    assert.equal(run.complete, true);
    assert.equal(run.output, "DONE_BEFORE_DEADLINE");
    assert.ok(Date.now() - started < 5000);
  } finally {
    try {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 0) spawnSync(process.platform === "win32" ? "taskkill.exe" : "kill",
        process.platform === "win32" ? ["/PID", String(pid), "/T", "/F"] : ["-9", String(pid)],
        { stdio: "ignore", windowsHide: true });
    } catch { /* grandchild already gone */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});

test("synchronous bridge returns the supervisor result", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ws-cursor-bridge-"));
  try {
    const agent = fakeAgent(dir, `
      process.stdin.resume();
      process.stdin.on("end", () => {
        process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "BRIDGE_OK" }) + "\\n");
      });
    `);
    const run = runCursorAgent({
      command: process.execPath, args: [agent], cwd: dir, prompt: PROMPT, timeoutMs: 20000,
      env: { ...process.env, RUNNER_TEMP: dir },
    });
    assert.equal(run.status, 0);
    assert.equal(run.output, "BRIDGE_OK");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function writeFakeLauncher(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "agent.mjs"), `
    import { appendFileSync } from "node:fs";
    if (process.argv.includes("--version")) { console.log("fake-agent 0.0.0"); process.exit(0); }
    if (process.argv.includes("status")) { console.log("Logged in"); process.exit(0); }
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { input += chunk; });
    process.stdin.on("end", () => {
      const args = process.argv.slice(2);
      appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ args, lines: input.split("\\n").length }) + "\\n");
      const mode = process.env.FAKE_AGENT_MODE || "ok";
      const out = value => process.stdout.write(JSON.stringify(value) + "\\n");
      out({ type: "system", subtype: "init", apiKeySource: "env" });
      out({ type: "user", message: { role: "user", content: [{ type: "text", text: input }] } });
      if (mode === "hang") {
        out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "PARTIAL_REVIEW" }] } });
        setInterval(() => {}, 1000);
        return;
      }
      out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "FAKE_REVIEW_OK" }] } });
      out({ type: "result", subtype: "success", is_error: false, result: "FAKE_REVIEW_OK" });
    });
  `);
  if (process.platform === "win32") {
    writeFileSync(path.join(dir, "agent.cmd"), '@echo off\r\nnode "%~dp0agent.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n');
  } else {
    writeFileSync(path.join(dir, "agent"), '#!/bin/sh\nexec node "$(dirname "$0")/agent.mjs" "$@"\n', { mode: 0o755 });
  }
}

function executorFixture(mode) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ws-cursor-e2e-"));
  const bin = mkdtempSync(path.join(os.tmpdir(), "ws-cursor-bin-"));
  writeFakeLauncher(bin);
  const task = path.join(root, "task.md");
  mkdirSync(path.join(root, "runtime"), { recursive: true });
  writeFileSync(path.join(root, "runtime", "test-profiles.json"), JSON.stringify({ projects: {} }));
  writeFileSync(task, [
    "---", "status: queued", "---", "# Cursor fixture", "",
    "## 現在這一份契約", "", "```text",
    "task_id cursor-stream-e2e", "executor cursor", "route agentic",
    "project .", "Output analysis", "```", "",
    "## Goal", "", "Return a short analysis.", "",
  ].join("\n"));
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.name", "fixture"]);
  git(root, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(path.join(root, ".gitignore"), "runtime/.mcp-audit/\nruntime/.mcp-trash/\nagent-log.jsonl\n");
  git(root, ["add", "task.md", "runtime/test-profiles.json", ".gitignore"]);
  git(root, ["commit", "--quiet", "-m", "fixture"]);
  const log = path.join(root, "agent-log.jsonl");
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    VAULT_WORKSPACE_ROOT: root,
    INBOX_PATH: task,
    RUNNER_TEMP: root,
    FAKE_AGENT_LOG: log,
    FAKE_AGENT_MODE: mode,
    GITHUB_RUN_ID: "", GITHUB_RUN_ATTEMPT: "", INBOX_OPERATION_ID: "",
    WHITE_STUDIO_EXECUTOR_ORDER: "cursor",
    WHITE_STUDIO_AGENT_TIMEOUT_SEC: "60",
  };
  return { root, bin, task, log, env };
}

test("executor hands the whole multiline prompt to Cursor and records the final answer", () => {
  const fixture = executorFixture("ok");
  try {
    const executor = fileURLToPath(new URL("./agentic_executor.js", import.meta.url));
    const result = spawnSync(process.execPath, [executor], { env: fixture.env, encoding: "utf8", timeout: 120000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const saved = readFileSync(fixture.task, "utf8");
    assert.match(saved, /^status: done$/m);
    assert.match(saved, /FAKE_REVIEW_OK/);
    assert.match(saved, /agent_prompt_delivery：`verified`/);
    assert.match(saved, /agent_output_state：`complete`/);
    const calls = readFileSync(fixture.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].lines > 10, "prompt reached the agent through stdin");
    assert.ok(!calls[0].args.some(arg => arg.includes("White Studio")));
    assert.ok(calls[0].args.includes("stream-json"));
  } finally {
    for (const dir of [fixture.root, fixture.bin]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); } catch { /* temp only */ }
    }
  }
});

test("executor persists partial output when the agent exceeds its deadline", () => {
  const fixture = executorFixture("hang");
  try {
    const executor = fileURLToPath(new URL("./agentic_executor.js", import.meta.url));
    const result = spawnSync(process.execPath, [executor], { env: fixture.env, encoding: "utf8", timeout: 150000 });
    assert.equal(result.status, 5, result.stdout + result.stderr);
    const saved = readFileSync(fixture.task, "utf8");
    assert.match(saved, /^status: blocked$/m);
    assert.match(saved, /agent_execution_failed/);
    assert.match(saved, /PARTIAL_REVIEW/);
    assert.match(saved, /agent_output_state：`partial`/);
    assert.match(saved, /agent_timed_out：`true`/);
  } finally {
    for (const dir of [fixture.root, fixture.bin]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); } catch { /* temp only */ }
    }
  }
});
