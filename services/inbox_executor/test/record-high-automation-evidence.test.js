import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  recordEvidence,
  verifyRecordedEvidence,
} from "../src/high_automation_evidence.js";
import { REGISTERED_PROJECT_IDS, R4_SOURCE_SNAPSHOT_SHA, sha256 } from "../src/r4_evidence.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const recordCli = path.resolve(__dirname, "..", "src", "record_high_automation_evidence.js");
const gateCli = path.resolve(__dirname, "..", "src", "high_automation_gate.js");

function makeWorkspaceFixture(root) {
  const runtimeDir = path.join(root, "runtime");
  const tasksDir = path.join(root, "智能體", "tasks");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  const profiles = {
    policy: { arbitrary_shell: false, unknown_project: "blocked" },
    projects: {
      "obsidian-vault-refactor-2026-09-08": { automation_mode: "manual_only", allowed_write_tools: [] },
      ...Object.fromEntries(
        REGISTERED_PROJECT_IDS.map((id) => [
          id,
          {
            root: `projects/${id}`,
            automation_mode: "bounded_write",
            allowed_write_tools: ["workspace.patch"],
            smoke_test_profile: id,
          },
        ])
      ),
    },
  };
  fs.writeFileSync(path.join(runtimeDir, "test-profiles.json"), JSON.stringify(profiles, null, 2), "utf8");
  const auditDir = path.join(runtimeDir, ".mcp-audit");
  fs.mkdirSync(auditDir, { recursive: true });
  return { profiles, auditDir };
}

test("record_high_automation_evidence CLI fails closed with exit 2 when required workspace inputs are missing", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "record-ha-missing-"));
  try {
    const outPath = path.join(tmp, "evidence.json");
    const run = spawnSync(process.execPath, [recordCli], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_WORKSPACE: tmp,
        HIGH_AUTOMATION_EVIDENCE_PATH: outPath,
      },
    });
    assert.equal(run.status, 2);
    assert.equal(fs.existsSync(outPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("recordEvidence persists verifiable packet and detects tampering on verifyRecordedEvidence", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "record-ha-roundtrip-"));
  try {
    const { profiles } = makeWorkspaceFixture(tmp);
    const outPath = path.join(tmp, "high-automation-evidence.json");
    const inputs = {
      context: {
        repository: "owner/test-vault",
        ref: "refs/heads/main",
        runner_environment: "self-hosted",
        workspace_sha: "a".repeat(40),
        runtime_sha: "b".repeat(40),
        run_id: "5001",
        run_attempt: "1",
      },
      now: Date.parse("2026-12-16T08:00:00Z"),
      profiles,
      r4SourceSnapshotSha: R4_SOURCE_SNAPSHOT_SHA,
      r4RegisteredProjects: REGISTERED_PROJECT_IDS.map((id) => ({
        project: id,
        status: "pass",
        smoke_test_profile: id,
      })),
      phaseAcceptance: {
        status: "fail",
        reasons: ["not_yet_verified"],
      },
      replayRuns: [],
      auditEntries: [],
      mcpCapabilities: { workspace_mcp: true },
    };

    const record = recordEvidence(inputs, outPath);
    assert.equal(fs.existsSync(outPath), true);
    assert.equal(record.assessment.ready, false);

    // Exclusive wx flag refuses silent overwrite of existing evidence file
    assert.throws(() => recordEvidence(inputs, outPath), /EEXIST/);

    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(parsed.assessment.provenance.run_id, "5001");
    const verified = verifyRecordedEvidence(parsed, inputs);
    assert.equal(verified.ready, false);

    // Tampering with recorded assessment must be detected by verifyRecordedEvidence
    const tampered = structuredClone(record);
    tampered.assessment.provenance.workspace_sha = "f".repeat(40);
    const tamperedResult = verifyRecordedEvidence(tampered, inputs);
    assert.equal(tamperedResult.ready, false);
    assert.ok(
      tamperedResult.reasons.includes("recorded_assessment_mismatch"),
      `expected recorded_assessment_mismatch, got: ${JSON.stringify(tamperedResult.reasons)}`
    );
    assert.equal(sha256("x").length, 64);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("high_automation_gate CLI returns non-zero when evidence packet is absent", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ha-missing-"));
  try {
    makeWorkspaceFixture(tmp);
    const outPath = path.join(tmp, "missing-evidence.json");
    const run = spawnSync(process.execPath, [gateCli], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_WORKSPACE: tmp,
        HIGH_AUTOMATION_EVIDENCE_PATH: outPath,
        GITHUB_REPOSITORY: "owner/test-vault",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: "a".repeat(40),
        GITHUB_RUN_ID: "5002",
        GITHUB_RUN_ATTEMPT: "1",
      },
    });
    assert.notEqual(run.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
