import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from core.agent_prompts import load_global_agent_prompt
from tools import check_case_collisions
from tools import sync_chatgpt_custom_instructions as sync

ROOT = Path(__file__).resolve().parents[1]


class PrivateSyncTests(unittest.TestCase):
    def test_private_writer_and_tracked_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            payload = {"source_path": "/synthetic/source", "about_user_message": "SYNTHETIC_ONLY", "about_model_message": "test"}
            sync.write_outputs(payload, root)
            target = root / sync.PRIVATE_DIR / "synced_chatgpt_custom_instructions.json"
            self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["about_user_message"], "SYNTHETIC_ONLY")
            self.assertFalse((root / "config/agent_profiles/synced_chatgpt_custom_instructions.json").exists())
            subprocess.run(["git", "add", "-f", str(target)], cwd=root, check=True)
            with self.assertRaises(RuntimeError):
                sync.write_outputs(payload, root)

    def test_dry_run_redacts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "synthetic.json"
            source.write_text(json.dumps({"about_user_message": "SYNTHETIC_ONLY"}), encoding="utf-8")
            output = io.StringIO()
            with patch("sys.argv", ["sync", "--workspace", tmp, "--source", str(source), "--dry-run"]), contextlib.redirect_stdout(output):
                self.assertEqual(sync.main(), 0)
            self.assertNotIn("SYNTHETIC_ONLY", output.getvalue())
            self.assertNotIn(str(source), output.getvalue())
            self.assertFalse((root / sync.PRIVATE_DIR).exists())

    def test_prompt_loader_prefers_local_and_falls_back_to_public(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pub = root / "config" / "agent_profiles" / "synced_chatgpt_custom_instructions.md"
            pub.parent.mkdir(parents=True, exist_ok=True)
            pub.write_text("SYNTHETIC_PUBLIC_FALLBACK", encoding="utf-8")
            self.assertEqual(load_global_agent_prompt(root), "SYNTHETIC_PUBLIC_FALLBACK")

            local = root / "config" / "agent_profiles" / ".local" / "synced_chatgpt_custom_instructions.md"
            local.parent.mkdir(parents=True, exist_ok=True)
            local.write_text("SYNTHETIC_LOCAL_OVERRIDE", encoding="utf-8")
            self.assertEqual(load_global_agent_prompt(root), "SYNTHETIC_LOCAL_OVERRIDE")

    def test_case_collision_scanner_skips_private_local_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            private_dir = root / "config" / "agent_profiles" / ".local"
            private_dir.mkdir(parents=True, exist_ok=True)
            (private_dir / "synthetic_private.md").write_text("x", encoding="utf-8")
            items = check_case_collisions.find_collisions(root)
            self.assertEqual(items, [])
            self.assertTrue(check_case_collisions._is_excluded_dir(root, private_dir))

    def test_cross_platform_sync_scripts_exclude_private_dirs(self):
        win_script = (ROOT / "tools" / "sync_workspace_windows.ps1").read_text(encoding="utf-8")
        mac_script = (ROOT / "tools" / "sync_ssd_to_hdd.sh").read_text(encoding="utf-8")
        self.assertIn(r"config\agent_profiles\.local", win_script)
        self.assertIn(".env.local", win_script)
        self.assertIn("config/agent_profiles/.local/", mac_script)
        self.assertIn("--exclude=.env.local", mac_script)

    def test_publish_private_repo_fails_closed_without_authorization(self):
        pub_script = (ROOT / "publish_private_repo.sh").read_text(encoding="utf-8")
        self.assertIn("TREVOR_PUBLISH_AUTHORIZED", pub_script)
        self.assertIn("--confirm-private-target", pub_script)
        self.assertIn("tools/privacy_gate.py", pub_script)
        self.assertIn("tools/scan_secrets.py", pub_script)
