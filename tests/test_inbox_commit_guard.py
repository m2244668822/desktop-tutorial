import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
GUARD_MODULE = (ROOT / "services" / "inbox_executor" / "src" / "inbox_commit_guard.js").resolve()


class InboxCommitGuardTests(unittest.TestCase):
    def setUp(self):
        self.node = shutil.which("node")
        if not self.node:
            self.skipTest("node unavailable")

    def _run_node(self, script: str, cwd: Path) -> dict:
        proc = subprocess.run(
            [self.node, "--input-type=module", "-e", script],
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"stdout={proc.stdout}\nstderr={proc.stderr}")
        return json.loads(proc.stdout.strip())

    def _init_synthetic_vault(self, root: Path) -> Path:
        subprocess.run(["git", "init", "-q", str(root)], check=True)
        subprocess.run(["git", "config", "user.name", "Synthetic Tester"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.email", "synthetic@example.invalid"], cwd=root, check=True)
        inbox = root / "智能體" / "chatgpt-inbox.md"
        inbox.parent.mkdir(parents=True, exist_ok=True)
        inbox.write_text("---\nstatus: queued\n---\n", encoding="utf-8")
        subprocess.run(["git", "add", "--", "智能體/chatgpt-inbox.md"], cwd=root, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "chore: seed synthetic inbox"], cwd=root, check=True)
        subprocess.run(["git", "branch", "upstream-ref"], cwd=root, check=True)
        return inbox

    def test_commits_inbox_only_and_passes_push_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inbox = self._init_synthetic_vault(root)
            inbox.write_text("---\nstatus: done\n---\n", encoding="utf-8")
            # Unstaged dirty file in working tree must NOT be committed.
            (root / "unrelated_unstaged_synthetic.md").write_text("SYNTHETIC_DIRTY", encoding="utf-8")

            module_url = GUARD_MODULE.as_uri()
            result = self._run_node(
                f"""
                import {{ commitInboxOnly, verifyPushScopeOnly }} from {json.dumps(module_url)};
                const c = commitInboxOnly({{
                  vaultRoot: {json.dumps(str(root))},
                  inboxRel: "智能體/chatgpt-inbox.md",
                  message: "inbox-daemon: done synthetic",
                }});
                const p = verifyPushScopeOnly({{
                  vaultRoot: {json.dumps(str(root))},
                  upstreamRef: "upstream-ref",
                  inboxRel: "智能體/chatgpt-inbox.md",
                }});
                console.log(JSON.stringify({{ c, p }}));
                """,
                cwd=root,
            )
            self.assertTrue(result["c"]["ok"])
            self.assertTrue(result["p"]["ok"])

    def test_blocks_commit_when_unrelated_file_already_staged(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inbox = self._init_synthetic_vault(root)
            head_before = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()

            # Pre-existing unrelated staged file (synthetic)
            private_note = root / "notes" / "synthetic_staged_private.md"
            private_note.parent.mkdir(parents=True, exist_ok=True)
            private_note.write_text("SYNTHETIC_STAGED_DATA", encoding="utf-8")
            subprocess.run(["git", "add", "--", "notes/synthetic_staged_private.md"], cwd=root, check=True)

            # Inbox also changed
            inbox.write_text("---\nstatus: done\n---\n", encoding="utf-8")

            module_url = GUARD_MODULE.as_uri()
            result = self._run_node(
                f"""
                import {{ commitInboxOnly }} from {json.dumps(module_url)};
                const c = commitInboxOnly({{
                  vaultRoot: {json.dumps(str(root))},
                  inboxRel: "智能體/chatgpt-inbox.md",
                  message: "inbox-daemon: should block",
                }});
                console.log(JSON.stringify(c));
                """,
                cwd=root,
            )
            self.assertFalse(result["ok"])
            self.assertEqual(result["code"], "unrelated_staged_files")
            self.assertEqual(result["unrelatedCount"], 1)

            # Verify no commit was created and the staged file was preserved untouched.
            head_after = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
            self.assertEqual(head_before, head_after)
            staged = subprocess.check_output(["git", "diff", "--cached", "--name-only"], cwd=root, text=True).strip()
            self.assertEqual(staged, "notes/synthetic_staged_private.md")

    def test_blocks_push_when_unpushed_commit_contains_non_inbox_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._init_synthetic_vault(root)
            extra = root / "synthetic_extra.md"
            extra.write_text("SYNTHETIC_EXTRA", encoding="utf-8")
            subprocess.run(["git", "add", "--", "synthetic_extra.md"], cwd=root, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "test: unrelated local commit"], cwd=root, check=True)

            module_url = GUARD_MODULE.as_uri()
            result = self._run_node(
                f"""
                import {{ verifyPushScopeOnly }} from {json.dumps(module_url)};
                const p = verifyPushScopeOnly({{
                  vaultRoot: {json.dumps(str(root))},
                  upstreamRef: "upstream-ref",
                  inboxRel: "智能體/chatgpt-inbox.md",
                }});
                console.log(JSON.stringify(p));
                """,
                cwd=root,
            )
            self.assertFalse(result["ok"])
            self.assertEqual(result["code"], "unpushed_non_inbox_paths")
            self.assertEqual(result["extraCount"], 1)


if __name__ == "__main__":
    unittest.main()
