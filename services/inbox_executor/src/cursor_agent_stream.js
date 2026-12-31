import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const AGENT_TIMEOUT_CEILING_SEC = 3600;
// Exit code a launcher wrapper uses when it stops the agent on its own deadline.
export const WRAPPER_TIMEOUT_EXIT = 124;
const OUTPUT_LIMIT = 24000;
const STREAM_TYPES = new Set(["system", "user", "assistant", "thinking", "tool_call", "result",
  "interaction_query", "retry", "connection", "usage"]);

export function agentTimeoutSeconds(value) {
  const requested = Number(value || 1200);
  if (!Number.isFinite(requested)) return 1200;
  return Math.max(60, Math.min(requested, AGENT_TIMEOUT_CEILING_SEC));
}

// The prompt travels on stdin. cmd.exe truncates a multiline argument at the
// first newline and interprets shell metacharacters inside it.
export function cursorAgentArgs(workspace) {
  return ["-p", "--workspace", workspace, "--output-format", "stream-json",
    "--stream-partial-output", "--sandbox", "enabled"];
}

function messageText(event) {
  const content = event?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(part => part && typeof part.text === "string" &&
    (part.type === undefined || part.type === "text")).map(part => part.text).join("");
}

const normalize = text => String(text || "").replace(/\r\n?/g, "\n").trim();

// Incremental reducer for Cursor stream-json. Only assistant text and the final
// result are kept. The echoed prompt, thinking deltas and tool payloads (which
// can contain whole files) never reach the persisted Result.
export function createCursorStreamReducer(prompt = "") {
  let seen = false;
  let final = null;
  let failed = false;
  let partial = "";
  let pending = "";
  let promptDelivery = "unverified";
  let apiKeySource = "unknown";
  let toolCalls = 0;
  const plain = [];

  const flush = () => {
    if (pending) partial = (partial + pending).slice(-OUTPUT_LIMIT);
    pending = "";
  };

  return {
    line(raw) {
      const text = String(raw || "").trim();
      if (!text) return;
      let event = null;
      if (text.startsWith("{")) {
        try { event = JSON.parse(text); } catch { return; }
      } else {
        if (!seen && plain.join("\n").length < OUTPUT_LIMIT) plain.push(text);
        return;
      }
      if (!event || typeof event !== "object" || !STREAM_TYPES.has(event.type)) return;
      seen = true;
      if (event.type === "system" && event.subtype === "init") {
        if (/^[a-z_-]{1,20}$/.test(String(event.apiKeySource || ""))) apiKeySource = event.apiKeySource;
      } else if (event.type === "user") {
        promptDelivery = normalize(messageText(event)) === normalize(prompt) ? "verified" : "mismatch";
      } else if (event.type === "assistant") {
        const chunk = messageText(event);
        // With --stream-partial-output each delta is followed by a buffered
        // copy of the same segment. Drop that copy.
        if (pending && chunk === pending) flush();
        else pending += chunk;
        if (pending.length > OUTPUT_LIMIT * 2) pending = pending.slice(-OUTPUT_LIMIT);
      } else if (event.type === "tool_call") {
        flush();
        if (event.subtype === "started") toolCalls += 1;
      } else if (event.type === "retry" && event.subtype === "starting" && !event.is_resume) {
        partial = "";
        pending = "";
      } else if (event.type === "result") {
        flush();
        failed = event.is_error === true;
        final = typeof event.result === "string" ? event.result : "";
      }
    },
    summary() {
      const complete = final !== null && !failed;
      const streamed = (final !== null && final.trim() ? final : partial + pending).trim();
      const output = (seen ? streamed : plain.join("\n").trim()).slice(-OUTPUT_LIMIT);
      return {
        seen, complete, failed, output, promptDelivery, apiKeySource, toolCalls,
        plain: seen ? "" : plain.join("\n").slice(-OUTPUT_LIMIT),
      };
    },
  };
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
      { stdio: "ignore", timeout: 15000, windowsHide: true });
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
  }
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
}

export function superviseCursorAgent({ command, args, cwd, prompt, timeoutMs, env = process.env }) {
  return new Promise(resolve => {
    const reducer = createCursorStreamReducer(prompt);
    const hash = crypto.createHash("sha256");
    let stdoutBytes = 0;
    let stderr = "";
    let buffer = "";
    let timedOut = false;
    let error = "";
    let settled = false;
    let graceTimer = null;

    // Node refuses to spawn a .cmd/.bat launcher directly. Route it through
    // cmd.exe; the prompt stays on stdin, so cmd never parses it.
    const batch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
    const quote = value => '"' + String(value).replace(/"/g, '""') + '"';
    const child = spawn(
      batch ? (env.ComSpec || process.env.ComSpec || "cmd.exe") : command,
      batch ? ["/d", "/s", "/c", '"' + [quote(command), ...args.map(quote)].join(" ") + '"'] : args,
      {
        cwd, env, shell: false, windowsHide: true,
        windowsVerbatimArguments: batch,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const finish = status => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (buffer) reducer.line(buffer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        status: timedOut || error ? null : status,
        error: timedOut ? "ETIMEDOUT" : error,
        timedOut: timedOut || status === WRAPPER_TIMEOUT_EXIT,
        stdoutBytes,
        outputSha256: hash.update("\n" + stderr).digest("hex"),
        ...reducer.summary(),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      graceTimer = setTimeout(() => finish(null), 2000);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      hash.update(chunk);
      stdoutBytes += Buffer.byteLength(chunk);
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        reducer.line(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.stdin.on("error", () => { /* child exited before reading the prompt */ });
    child.stdin.end(prompt);
    child.on("error", err => { error = err.code || "spawn_failed"; finish(null); });
    // A leftover grandchild can hold the pipes open after the agent exits.
    // The run itself has already ended, so the execution deadline must not
    // rewrite that observed exit status. Pipe draining stays on the grace timer.
    child.on("exit", code => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => finish(code), 2000);
    });
    child.on("close", code => finish(code));
  });
}

// Synchronous bridge for agentic_executor.js.
export function runCursorAgent({ command, args, cwd, prompt, timeoutMs, env }) {
  const dir = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), "ws-cursor-run-"));
  const specPath = path.join(dir, "spec.json");
  const resultPath = path.join(dir, "result.json");
  try {
    fs.writeFileSync(specPath, JSON.stringify({ command, args, cwd, prompt, timeoutMs, resultPath }), { mode: 0o600 });
    const bridge = spawnSync(process.execPath, [fileURLToPath(import.meta.url), specPath], {
      cwd, env, shell: false, stdio: "ignore", timeout: timeoutMs + 45000, windowsHide: true,
    });
    if (fs.existsSync(resultPath)) return JSON.parse(fs.readFileSync(resultPath, "utf8"));
    return {
      status: null, error: bridge.error?.code || "cursor_supervisor_failed",
      timedOut: bridge.error?.code === "ETIMEDOUT", stdoutBytes: 0,
      outputSha256: crypto.createHash("sha256").update("\n").digest("hex"),
      ...createCursorStreamReducer(prompt).summary(),
    };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp only */ }
  }
}

export function cursorResultFields(run) {
  const state = run.complete && !run.error && run.status === 0 ? "complete" : run.output ? "partial" : "empty";
  return [
    `- agent_output_state：\`${state}\``,
    `- agent_timed_out：\`${run.timedOut ? "true" : "false"}\``,
    `- agent_prompt_delivery：\`${run.promptDelivery}\``,
    `- agent_auth_source：\`${run.apiKeySource}\``,
    `- agent_stream_bytes：${run.stdoutBytes}`,
    `- agent_tool_calls：${run.toolCalls}`,
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2]) {
  const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  fs.rmSync(process.argv[2], { force: true });
  superviseCursorAgent(spec).then(result => {
    fs.writeFileSync(spec.resultPath, JSON.stringify(result), { mode: 0o600 });
    process.exit(0);
  });
}
