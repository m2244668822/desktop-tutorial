import assert from "node:assert/strict";
import { test } from "node:test";
import { agentEnvironment, pushResultBranch } from "./git_publication.js";
import { resolveOperationId } from "./operation.js";

test("workflow operations retain the bound identity and reject incomplete bindings", () => {
  const bound = { taskId: "smoke-001", runId: "12345", attempt: "2", operationId: "gha-12345-2-smoke-001" };
  assert.equal(resolveOperationId(bound), bound.operationId);
  for (const changes of [
    { operationId: "" }, { operationId: "gha-12345-1-smoke-001" },
    { runId: "" }, { attempt: "" }, { runId: "abc" },
  ]) {
    assert.throws(() => resolveOperationId({ ...bound, ...changes }), /workflow_operation_identity_mismatch/);
  }
  assert.match(resolveOperationId({ taskId: "local" }), /^[0-9a-f-]{36}$/);
  assert.throws(() => resolveOperationId({}), /task_id_required/);
});

test("agent environment excludes credentials", () => {
  assert.deepEqual(agentEnvironment({
    PATH: "example", GITHUB_TOKEN: "dummy", OPENAI_API_KEY: "dummy",
    WHITE_STUDIO_GIT_AUTH_HEADER: "dummy", PASSWORD: "dummy", HOME: "example",
  }), { PATH: "example", HOME: "example" });
});

test("result publication is limited to the matching repository and runner branch", () => {
  const env = { GITHUB_RUN_ID: "12345", GITHUB_REPOSITORY: "owner/repo", GITHUB_TOKEN: "synthetic-token" };
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    return args[0] === "remote"
      ? { status: 0, stdout: "https://github.com/owner/repo.git\n" }
      : { status: 0, stdout: options.env.WHITE_STUDIO_GIT_AUTH_HEADER, stderr: env.GITHUB_TOKEN };
  };
  const result = pushResultBranch(".", "runner/smoke-001", env, run);
  assert.equal(result.status, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].command, "git");
  assert.ok(calls[1].args.includes("HEAD:refs/heads/runner/smoke-001"));
  assert.ok(!JSON.stringify(calls[1].args).includes(env.GITHUB_TOKEN));
  assert.equal(result.stdout, "[REDACTED]");
  assert.equal(result.stderr, "[REDACTED]");
  assert.equal(pushResultBranch(".", "main", env, () => { throw Error("unexpected"); }).status, 1);
  assert.equal(pushResultBranch(".", "runner/test", { ...env, GITHUB_TOKEN: "" }, run).status, 1);
  let count = 0;
  const mismatch = pushResultBranch(".", "runner/test", env, () => {
    count++;
    return { status: 0, stdout: "https://github.com/other/repo.git" };
  });
  assert.equal(mismatch.stderr, "runner_origin_mismatch");
  assert.equal(count, 1);
});
