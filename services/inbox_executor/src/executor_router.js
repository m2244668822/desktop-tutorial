import { classifyMechanicalActions, currentTaskEnvelope } from "./inbox.js";

const EXECUTORS = new Set(["auto", "mechanical", "inbox-daemon", "codex", "antigravity", "cursor", "vscode", "training"]);
const ROUTES = new Set(["mechanical", "agentic", "training"]);
const TRAINING_PROFILES = new Set(["moe-taxonomy-305-v1"]);

export function contractField(text, name) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const envelope = currentTaskEnvelope(text);
  // Project identifiers may be human-readable workspace labels or paths and
  // can therefore contain spaces. Other routing fields remain single-token
  // values so malformed contracts are still rejected early.
  const valuePattern = String(name).toLowerCase() === "project" ? "(.+?)" : "([^\\s#]+)";
  const match = envelope.match(
    new RegExp("^\\s*" + escaped + "\\s+(?:`([^`]+)`|" + valuePattern + ")\\s*$", "mi")
  );
  return String(match?.[1] || match?.[2] || "").trim();
}

function normalizeRequested(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return { requested: "auto", valid: true };
  return { requested: raw, valid: EXECUTORS.has(raw) };
}

function readiness(capabilities, executor) {
  const row = capabilities?.executor_readiness?.[executor] || {};
  return {
    installed: Boolean(row.installed),
    authenticated: Boolean(row.authenticated),
    headless_ready: Boolean(row.headless_ready),
    interactive_only: Boolean(row.interactive_only),
  };
}

function parsePercent(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(100, parsed));
}

function truthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function quotaState(capabilities, env, executor, nowMs = Date.now()) {
  const upper = executor.toUpperCase();
  const row = capabilities?.executor_quota?.[executor] || {};
  const envExhausted = truthy(env[`WHITE_STUDIO_${upper}_QUOTA_EXHAUSTED`]);
  const envCooldown = String(env[`WHITE_STUDIO_${upper}_COOLDOWN_UNTIL`] || "").trim();
  const cooldownUntil = String(row.cooldown_until || envCooldown || "").trim() || null;
  const cooldownMs = cooldownUntil ? Date.parse(cooldownUntil) : NaN;
  const cooldownActive = Number.isFinite(cooldownMs) && cooldownMs > nowMs;
  const zeroRemaining = typeof row.remaining === "number" && row.remaining <= 0;
  const exhausted = Boolean(row.quota_exhausted) || envExhausted || cooldownActive || zeroRemaining;
  const reason = cooldownActive
    ? "quota_cooldown_active"
    : (Boolean(row.quota_exhausted) || envExhausted || zeroRemaining)
      ? "quota_exhausted"
      : "ok";
  return { available: !exhausted, exhausted, reason, cooldown_until: cooldownUntil };
}

function executorLoadHint(env, name) {
  const upper = name.toUpperCase();
  return {
    capacity: parsePercent(env[`WHITE_STUDIO_${upper}_CAPACITY`], 100),
    load: parsePercent(env[`WHITE_STUDIO_${upper}_LOAD`], 0),
    busy: truthy(env[`WHITE_STUDIO_${upper}_BUSY`]),
  };
}

function hasCapacityHints(env) {
  return ["CODEX", "ANTIGRAVITY", "CURSOR"].some((name) =>
    ["CAPACITY", "LOAD", "BUSY"].some((field) =>
      Object.prototype.hasOwnProperty.call(env, `WHITE_STUDIO_${name}_${field}`)
    )
  );
}

export function routeInboxTask(text, capabilities = {}, env = process.env) {
  const requestedState = normalizeRequested(contractField(text, "executor"));
  const requested = requestedState.requested;
  const explicitRoute = String(contractField(text, "route") || "").toLowerCase();
  const mechanical = classifyMechanicalActions(text);
  const inferredRoute = mechanical.ok ? "mechanical" : "agentic";
  const route = explicitRoute || inferredRoute;

  if (explicitRoute && !ROUTES.has(explicitRoute)) {
    return {
      ok: false,
      route,
      requested_executor: requested,
      selected_executor: null,
      reason: "unknown_route",
      code: "invalid_route",
      headless: true,
      requires_ui: false,
    };
  }

  if (!requestedState.valid) {
    return {
      ok: false,
      route,
      requested_executor: requested,
      selected_executor: null,
      reason: "unknown_executor",
      code: "invalid_executor",
      headless: true,
      requires_ui: false,
    };
  }

  if (route === "training") {
    const profile = String(contractField(text, "training_profile") || "").toLowerCase();
    const contractSha256 = String(contractField(text, "headless_contract_sha256") || "").toLowerCase();
    if (requested !== "auto" && requested !== "training") {
      return {
        ok: false,
        route,
        requested_executor: requested,
        selected_executor: null,
        reason: "training_route_requires_dedicated_executor",
        code: "executor_mismatch",
        headless: true,
        requires_ui: false,
      };
    }
    if (!TRAINING_PROFILES.has(profile)) {
      return {
        ok: false,
        route,
        requested_executor: requested,
        selected_executor: null,
        reason: "training_profile_missing_or_unsupported",
        code: "training_profile_required",
        headless: true,
        requires_ui: false,
      };
    }
    if (!/^[0-9a-f]{64}$/.test(contractSha256)) {
      return {
        ok: false,
        route,
        requested_executor: requested,
        selected_executor: null,
        reason: "headless_training_contract_sha256_required",
        code: "headless_contract_hash_invalid",
        headless: true,
        requires_ui: false,
      };
    }
    return {
      ok: true,
      route,
      requested_executor: requested,
      selected_executor: "training",
      reason: "bounded_training_profile_selected",
      code: "ok",
      headless: true,
      requires_ui: false,
      training_profile: profile,
      headless_contract_sha256: contractSha256,
    };
  }

  if (requested === "training") {
    return {
      ok: false,
      route,
      requested_executor: requested,
      selected_executor: null,
      reason: "training_executor_requires_training_route",
      code: "executor_mismatch",
      headless: true,
      requires_ui: false,
    };
  }

  if (route === "mechanical") {
    if (!mechanical.ok) {
      return {
        ok: false,
        route,
        requested_executor: requested,
        selected_executor: null,
        reason: mechanical.code || "missing_actions",
        code: mechanical.code || "missing_actions",
        headless: true,
        requires_ui: false,
      };
    }
    return {
      ok: true,
      route,
      requested_executor: requested,
      selected_executor: "inbox-daemon",
      reason: "mechanical_actions_present",
      code: "ok",
      headless: true,
      requires_ui: false,
    };
  }

  const project = contractField(text, "project");
  if (!project) {
    return {
      ok: false,
      route,
      requested_executor: requested,
      selected_executor: null,
      reason: "agentic_project_required",
      code: "project_required",
      headless: true,
      requires_ui: false,
    };
  }

  if (requested === "mechanical" || requested === "inbox-daemon") {
    return {
      ok: false,
      route,
      requested_executor: requested,
      selected_executor: null,
      reason: "agentic_task_requested_mechanical_executor",
      code: "executor_mismatch",
      headless: true,
      requires_ui: false,
    };
  }

  if (requested === "vscode") {
    const state = readiness(capabilities, "vscode");
    return {
      ok: false,
      route,
      requested_executor: requested,
      selected_executor: state.installed ? "vscode" : null,
      reason: state.installed ? "vscode_requires_interactive_agent_host" : "vscode_unavailable",
      code: state.installed ? "interactive_executor_required" : "executor_unavailable",
      headless: false,
      requires_ui: true,
    };
  }

  const canUse = (name) => readiness(capabilities, name).headless_ready;
  const nowMs = Number.isFinite(Number(env.WHITE_STUDIO_NOW_MS)) ? Number(env.WHITE_STUDIO_NOW_MS) : Date.now();

  if (requested === "codex" || requested === "antigravity" || requested === "cursor") {
    if (!canUse(requested)) {
      return {
        ok: false,
        route,
        requested_executor: requested,
        selected_executor: null,
        reason: requested + "_not_headless_ready",
        code: "executor_unavailable",
        headless: true,
        requires_ui: false,
      };
    }
    const quota = quotaState(capabilities, env, requested, nowMs);
    if (quota.exhausted) {
      // Never silently substitute a locked executor when its quota is exhausted.
      return {
        ok: false,
        route,
        requested_executor: requested,
        selected_executor: null,
        reason: `${requested}_${quota.reason}`,
        code: "executor_quota_exhausted",
        headless: true,
        requires_ui: false,
        cooldown_until: quota.cooldown_until,
      };
    }
    return {
      ok: true,
      route,
      requested_executor: requested,
      selected_executor: requested,
      reason: "explicit_executor_ready",
      code: "ok",
      headless: true,
      requires_ui: false,
    };
  }

  const order = String(env.WHITE_STUDIO_EXECUTOR_ORDER || "codex,antigravity,cursor")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item === "codex" || item === "antigravity" || item === "cursor");

  const uniqueOrder = [...new Set(order)];
  const skippedExecutors = [];
  const eligible = [];
  for (const candidate of uniqueOrder) {
    if (!canUse(candidate)) {
      skippedExecutors.push({ executor: candidate, reason: "not_headless_ready" });
      continue;
    }
    const quota = quotaState(capabilities, env, candidate, nowMs);
    if (quota.exhausted) {
      skippedExecutors.push({ executor: candidate, reason: quota.reason, cooldown_until: quota.cooldown_until });
      continue;
    }
    eligible.push(candidate);
  }

  if (hasCapacityHints(env)) {
    const ranked = eligible
      .map((candidate, index) => {
        const hint = executorLoadHint(env, candidate);
        const score = !hint.busy && hint.capacity > 0
          ? hint.capacity - hint.load
          : -1;
        return { candidate, index, score, ...hint };
      })
      .filter((item) => item.score >= 0)
      .sort((a, b) => (b.score - a.score) || (a.index - b.index));

    if (ranked.length > 0) {
      const picked = ranked[0];
      return {
        ok: true,
        route,
        requested_executor: "auto",
        selected_executor: picked.candidate,
        reason: "capacity_selected_" + picked.candidate,
        code: "ok",
        headless: true,
        requires_ui: false,
        ...(skippedExecutors.length ? { skipped_executors: skippedExecutors } : {}),
        scheduler: {
          policy: "capacity-aware-v1",
          capacity: picked.capacity,
          load: picked.load,
          score: picked.score,
        },
      };
    }
  }

  if (eligible.length > 0) {
    const picked = eligible[0];
    const usedFallback = skippedExecutors.some((item) => item.reason.startsWith("quota"));
    return {
      ok: true,
      route,
      requested_executor: "auto",
      selected_executor: picked,
      reason: (usedFallback ? "fallback_selected_" : "auto_selected_") + picked,
      code: "ok",
      headless: true,
      requires_ui: false,
      ...(skippedExecutors.length ? { skipped_executors: skippedExecutors } : {}),
    };
  }

  const allQuotaExhausted = skippedExecutors.length > 0 && skippedExecutors.some((item) => item.reason.startsWith("quota"));
  return {
    ok: false,
    route,
    requested_executor: "auto",
    selected_executor: null,
    reason: allQuotaExhausted ? "all_executors_quota_exhausted" : "no_headless_executor_ready",
    code: allQuotaExhausted ? "executor_quota_exhausted" : "executor_unavailable",
    headless: true,
    requires_ui: false,
    ...(skippedExecutors.length ? { skipped_executors: skippedExecutors } : {}),
  };
}
