import contextlib
import io
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools import privacy_gate
from tools.privacy_gate import APPROVED, ROOT, ZERO_SHA, violations
from tools.publish_authorization import authorize_publish


def _init_repo_with_approved_snapshots(root: Path) -> str:
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    subprocess.run(["git", "config", "user.name", "Synthetic Tester"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.email", "synthetic@example.invalid"], cwd=root, check=True)
    for rel in APPROVED:
        src = ROOT / rel
        dst = root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
    subprocess.run(["git", "add", "--", *APPROVED.keys()], cwd=root, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "chore: seed approved snapshots"], cwd=root, check=True)
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()


class PrivacyGateTests(unittest.TestCase):
    def setUp(self):
        self.entries = [(p, s, "100644", "0") for p, s in APPROVED.items()]

    def test_approved(self):
        self.assertEqual(violations(self.entries), 0)

    def test_private_path(self):
        self.assertGreater(violations(self.entries + [("config/agent_profiles/.local/synthetic.json", "0", "100644", "0")]), 0)

    def test_modified_snapshot(self):
        p, _, m, s = self.entries[0]
        self.assertGreater(violations([(p, "0", m, s), self.entries[1]]), 0)

    def test_missing_snapshot(self):
        self.assertGreater(violations(self.entries[1:]), 0)

    def test_duplicate_snapshot(self):
        self.assertGreater(violations(self.entries + [("synced_chatgpt_custom_instructions.md", "0", "100644", "0")]), 0)

    def test_pre_push_blocks_deleted_private_file_in_pending_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base_sha = _init_repo_with_approved_snapshots(root)

            # Commit 1 introduces synthetic private file; Commit 2 deletes it.
            secret_file = root / "config" / "agent_profiles" / ".local" / "synthetic_leak.json"
            secret_file.parent.mkdir(parents=True, exist_ok=True)
            secret_file.write_text('{"synthetic": "SYNTHETIC_HISTORY_SECRET"}\n', encoding="utf-8")
            subprocess.run(["git", "add", "-f", str(secret_file)], cwd=root, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "test: synthetic leak"], cwd=root, check=True)

            subprocess.run(["git", "rm", "-q", str(secret_file)], cwd=root, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "test: remove synthetic leak"], cwd=root, check=True)
            head_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()

            # Index is clean, but pending push history MUST fail closed without echoing path/content.
            index_out = io.StringIO()
            with contextlib.redirect_stdout(index_out):
                self.assertEqual(privacy_gate.main(["--repo", str(root)]), 0)

            pre_push_line = f"refs/heads/main {head_sha} refs/heads/main {base_sha}\n"
            history_out = io.StringIO()
            with contextlib.redirect_stdout(history_out):
                rc = privacy_gate.main(["--repo", str(root), "--pre-push"], stdin=io.StringIO(pre_push_line))
            self.assertEqual(rc, 1)
            self.assertNotIn("synthetic_leak.json", history_out.getvalue())
            self.assertNotIn("SYNTHETIC_HISTORY_SECRET", history_out.getvalue())

            # New-branch push (remote_sha == ZERO_SHA) must also catch it.
            new_branch_line = f"refs/heads/feature {head_sha} refs/heads/feature {ZERO_SHA}\n"
            new_branch_out = io.StringIO()
            with contextlib.redirect_stdout(new_branch_out):
                rc_new = privacy_gate.main(["--repo", str(root), "--pre-push"], stdin=io.StringIO(new_branch_line))
            self.assertEqual(rc_new, 1)

    def test_pre_push_allows_clean_commits_and_branch_deletion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base_sha = _init_repo_with_approved_snapshots(root)
            note = root / "synthetic_public_note.txt"
            note.write_text("synthetic clean change\n", encoding="utf-8")
            subprocess.run(["git", "add", "--", "synthetic_public_note.txt"], cwd=root, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "docs: synthetic clean commit"], cwd=root, check=True)
            head_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = privacy_gate.main(
                    ["--repo", str(root), "--pre-push"],
                    stdin=io.StringIO(f"refs/heads/main {head_sha} refs/heads/main {base_sha}\n"),
                )
            self.assertEqual(rc, 0)

            del_out = io.StringIO()
            with contextlib.redirect_stdout(del_out):
                rc_del = privacy_gate.main(
                    ["--repo", str(root), "--pre-push"],
                    stdin=io.StringIO(f"(delete) {ZERO_SHA} refs/heads/old {head_sha}\n"),
                )
            self.assertEqual(rc_del, 0)

    def test_pre_push_fails_closed_on_malformed_stdin(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = privacy_gate.main(["--repo", str(ROOT), "--pre-push"], stdin=io.StringIO("malformed-line\n"))
        self.assertEqual(rc, 1)

    def test_githooks_have_executable_mode_in_index(self):
        raw = subprocess.check_output(["git", "ls-files", "-s", "--", ".githooks"], cwd=ROOT, text=True)
        modes = {}
        for line in raw.splitlines():
            meta, path = line.split("\t", 1)
            modes[path] = meta.split()[0]
        for hook in (".githooks/pre-commit", ".githooks/pre-push", ".githooks/commit-msg"):
            self.assertEqual(modes.get(hook), "100755", f"{hook} must be executable (100755)")


class PublishAuthorizationTests(unittest.TestCase):
    def test_least_privilege_scopes_and_private_denial(self):
        res_ro = authorize_publish(["智能體/chatgpt-inbox.md"], "read_only", explicit_approval=True, repo_root=ROOT)
        self.assertFalse(res_ro["allowed"])
        self.assertEqual(res_ro["reason"], "scope_not_authorized")

        res_inbox = authorize_publish(["智能體/chatgpt-inbox.md"], "inbox_writeback", repo_root=ROOT)
        self.assertTrue(res_inbox["allowed"])

        res_inbox_extra = authorize_publish(
            ["智能體/chatgpt-inbox.md", "README.md"], "inbox_writeback", repo_root=ROOT
        )
        self.assertFalse(res_inbox_extra["allowed"])
        self.assertEqual(res_inbox_extra["reason"], "path_outside_scope")

        res_need_approval = authorize_publish(
            ["config/agent_profiles/synced_chatgpt_custom_instructions.md"],
            "public_snapshot_publish",
            explicit_approval=False,
            repo_root=ROOT,
        )
        self.assertFalse(res_need_approval["allowed"])
        self.assertEqual(res_need_approval["reason"], "explicit_approval_required")

        res_ok = authorize_publish(
            ["config/agent_profiles/synced_chatgpt_custom_instructions.md"],
            "public_snapshot_publish",
            explicit_approval=True,
            repo_root=ROOT,
        )
        self.assertTrue(res_ok["allowed"])

        res_private = authorize_publish(
            ["config/agent_profiles/.local/synthetic.json"],
            "public_snapshot_publish",
            explicit_approval=True,
            repo_root=ROOT,
        )
        self.assertFalse(res_private["allowed"])
        self.assertEqual(res_private["reason"], "forbidden_private_path")

        res_traversal = authorize_publish(
            ["../.env"], "inbox_writeback", explicit_approval=True, repo_root=ROOT
        )
        self.assertFalse(res_traversal["allowed"])
        self.assertEqual(res_traversal["reason"], "unsafe_path")

    def test_modified_snapshot_denied_even_with_approval(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _init_repo_with_approved_snapshots(root)
            snap = root / "config" / "agent_profiles" / "synced_chatgpt_custom_instructions.md"
            snap.write_text("# SYNTHETIC MODIFIED SNAPSHOT\n", encoding="utf-8")
            subprocess.run(["git", "add", "--", str(snap)], cwd=root, check=True)
            res = authorize_publish(
                ["config/agent_profiles/synced_chatgpt_custom_instructions.md"],
                "public_snapshot_publish",
                explicit_approval=True,
                repo_root=root,
            )
            self.assertFalse(res["allowed"])
            self.assertEqual(res["reason"], "privacy_gate_failed")
