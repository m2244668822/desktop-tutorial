function classifyError(value) {
  const text = String(value || "");
  if (/approval|requires confirmation|not trusted|untrusted/i.test(text)) return "approval_or_trust";
  if (/timed? ?out|etimedout/i.test(text)) return "timeout";
  if (/schema|invalid (?:argument|parameters)/i.test(text)) return "invalid_tool_contract";
  if (/not (?:available|found|exposed)|unknown tool|no .*tools/i.test(text)) return "tool_unavailable";
  if (/(?:usage|rate)\s*limit|quota|too many requests|\b429\b/i.test(text)) return "quota_or_rate_limit";
  if (/not logged in|unauthorized|re-authenticate|login required|authentication|\b401\b|\b403\b/i.test(text)) return "auth_required";
  if (/failed to|error|cannot|could not|refus/i.test(text)) return "other_error";
  return "none";
}

export const fixtureTools = ["workspace_list", "runtime_capabilities", "workspace_read", "runtime_run_test"];
export const fixtureServer = "rts01-fixture";

// A successful tool call cannot override an unresolved executor diagnostic.
export function hasRtsExecutionEvidence(diagnostics, report, observedMethods, requiredMethods) {
  return Array.isArray(diagnostics?.errors) && diagnostics.errors.length === 0 &&
    report?.root === "match" && report.status === "done" &&
    requiredMethods.every(method => observedMethods.has(method));
}

/**
 * Summarize Codex JSONL events and stderr into sanitized diagnostics without
 * retaining raw prompts, outputs, or credentials.
 */
export function inspectRtsAgentEvents(stdout, stderr) {
  const calls = [];
  const eventTypes = new Set();
  let final = "";
  const errors = new Set();
  const errorSources = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (typeof event.type === "string" && /^[a-z0-9_.-]{1,40}$/i.test(event.type)) {
      eventTypes.add(event.type);
    }
    if (event.type === "error" || event.type === "turn.failed") {
      const classified = classifyError(event.message || event.error?.message);
      errors.add(classified === "none" ? "other_error" : classified);
      errorSources.add("codex_event");
    }
    const item = event.item;
    if (!item) continue;
    if (event.type === "item.completed" && item.type === "agent_message") {
      final = typeof item.text === "string" ? item.text : "";
    }
    if (item.type !== "mcp_tool_call" || !["item.started", "item.completed"].includes(event.type)) continue;
    calls.push({
      server: [fixtureServer, "vault-workspace"].includes(item.server) ? item.server : "other",
      tool: fixtureTools.includes(item.tool) ? item.tool : "other",
      stage: event.type === "item.started" ? "attempt" : item.status === "completed" && !item.error ? "completed" : "failed",
      error: classifyError(item.error?.message),
    });
  }
  const stderrText = String(stderr || "").trim();
  const stderrClass = classifyError(stderrText);
  if (stderrClass !== "none") {
    errors.add(stderrClass);
    errorSources.add("stderr");
  } else if (stderrText && !final) {
    errors.add("unclassified_stderr");
    errorSources.add("stderr");
  }
  errors.delete("none");
  return {
    final,
    calls,
    errors: [...errors],
    error_sources: [...errorSources],
    stderr_class: stderrClass,
    event_types: [...eventTypes],
    stderr_non_empty: Boolean(stderrText),
    final_hint: classifyError(final),
  };
}

export function classifyRtsReport(final, expectedRoot, pathApi) {
  let report;
  try { report = JSON.parse(final); } catch {
    return { status: "unverified", root: final ? "invalid_report_json" : "missing_report" };
  }
  const status = ["done", "blocked"].includes(report?.status) ? report.status : "unverified";
  if (typeof report?.workspace_root !== "string" || !report.workspace_root.trim()) {
    return { status, root: "missing_root" };
  }
  if (!pathApi.isAbsolute(report.workspace_root)) return { status, root: "relative_root" };
  const normalize = root => {
    const resolved = pathApi.resolve(root);
    return pathApi.sep === "\\" ? resolved.toLowerCase() : resolved;
  };
  return { status, root: normalize(report.workspace_root) === normalize(expectedRoot) ? "match" : "mismatch" };
}
