import { spawnSync } from "node:child_process";

export function agentEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/(?:TOKEN|API_KEY|PASSWORD|SECRET|CREDENTIAL|COOKIE|AUTHORIZATION|AUTH_HEADER)/i.test(key)
  ));
}

// The orchestrator alone may use the Actions credential for its own repository.
export function pushResultBranch(cwd, branch, env, run = spawnSync) {
  const options = { cwd, encoding: "utf8", shell: false, timeout: 120000 };
  if (!/^runner\/[a-z0-9_-]+$/.test(branch)) {
    return { status: 1, stderr: "invalid_result_branch" };
  }
  let args = ["push", "origin", "HEAD:refs/heads/" + branch];
  const childEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  if (env.GITHUB_RUN_ID) {
    const repo = String(env.GITHUB_REPOSITORY || "");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.GITHUB_TOKEN) {
      return { status: 1, stderr: "runner_github_authorization_missing" };
    }
    const remote = run("git", ["remote", "get-url", "origin"], options);
    const url = String(remote.stdout || "").trim();
    const expected = "https://github.com/" + repo;
    if (remote.status !== 0 || ![expected, expected + ".git"].includes(url)) {
      return { status: 1, stderr: "runner_origin_mismatch" };
    }
    const encoded = Buffer.from("x-access-token:" + env.GITHUB_TOKEN).toString("base64");
    const header = "AUTHORIZATION: basic " + encoded;
    childEnv.WHITE_STUDIO_GIT_AUTH_HEADER = header;
    args = ["--config-env=http.https://github.com/.extraheader=WHITE_STUDIO_GIT_AUTH_HEADER", ...args];
    const result = run("git", args, { ...options, env: childEnv });
    const redact = value => String(value || "").split(header).join("[REDACTED]").split(encoded).join("[REDACTED]").split(env.GITHUB_TOKEN).join("[REDACTED]");
    return { status: result.status, stdout: redact(result.stdout), stderr: redact(result.stderr) };
  }
  return run("git", args, { ...options, env: childEnv });
}
