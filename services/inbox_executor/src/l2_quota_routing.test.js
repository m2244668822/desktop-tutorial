import assert from "node:assert/strict";
import test from "node:test";
import { routeInboxTask } from "./executor_router.js";

function bothReadyCapabilities(extra = {}) {
  return {
    executor_readiness: {
      codex: { installed: true, authenticated: true, headless_ready: true },
      cursor: { installed: true, authenticated: true, headless_ready: true },
    },
    ...extra,
  };
}

test("L2 quota fence: locked executor never silently falls back when quota is exhausted", () => {
  const contract = [
    "task_id       l2-locked-codex",
    "route         agentic",
    "executor      codex",
    "project       automation-fixture",
    "Output        implementation",
  ].join("\n");
  const caps = bothReadyCapabilities({
    executor_quota: { codex: { quota_exhausted: true } },
  });
  const decision = routeInboxTask(contract, caps, {});
  assert.equal(decision.ok, false);
  assert.equal(decision.code, "executor_quota_exhausted");
  assert.equal(decision.selected_executor, null);
});

test("L2 auto fallback: auto executor routes to next ready executor when primary is quota-limited", () => {
  const contract = [
    "task_id       l2-auto-fallback",
    "route         agentic",
    "executor      auto",
    "project       automation-fixture",
    "Output        implementation",
  ].join("\n");
  const caps = bothReadyCapabilities({
    executor_quota: {
      codex: { quota_exhausted: true, cooldown_until: "2099-01-01T00:00:00Z" },
    },
  });
  const decision = routeInboxTask(contract, caps, {});
  assert.equal(decision.ok, true);
  assert.equal(decision.selected_executor, "cursor");
  assert.equal(decision.reason, "fallback_selected_cursor");
  assert.equal(decision.skipped_executors?.[0]?.executor, "codex");
});

test("L2 cooldown recovery: expired cooldown allows primary executor selection again", () => {
  const contract = [
    "task_id       l2-cooldown-expired",
    "route         agentic",
    "executor      auto",
    "project       automation-fixture",
    "Output        implementation",
  ].join("\n");
  const caps = bothReadyCapabilities({
    executor_quota: {
      codex: { cooldown_until: "2026-12-16T00:00:00Z" },
    },
  });
  const decision = routeInboxTask(contract, caps, {
    WHITE_STUDIO_NOW_MS: String(Date.parse("2026-12-16T12:00:00Z")),
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.selected_executor, "codex");
  assert.equal(decision.reason, "auto_selected_codex");
});
