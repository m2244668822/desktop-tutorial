import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from tools import sync_chatgpt_custom_instructions as sync

class PrivateSyncTests(unittest.TestCase):
    def test_private_writer_and_tracked_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            payload = {"source_path": "/synthetic/source", "about_user_message": "SYNTHETIC_ONLY", "about_model_message": "test"}
            sync.write_outputs(payload, root)
            target = root / sync.PRIVATE_DIR / "synced_chatgpt_custom_instructions.json"
            self.assertEqual(json.loads(target.read_text())["about_user_message"], "SYNTHETIC_ONLY")
            self.assertFalse((root / "config/agent_profiles/synced_chatgpt_custom_instructions.json").exists())
            subprocess.run(["git", "add", "-f", str(target)], cwd=root, check=True)
            with self.assertRaises(RuntimeError):
                sync.write_outputs(payload, root)

    def test_dry_run_redacts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "synthetic.json"
            source.write_text(json.dumps({"about_user_message": "SYNTHETIC_ONLY"}))
            output = io.StringIO()
            with patch("sys.argv", ["sync", "--workspace", tmp, "--source", str(source), "--dry-run"]), contextlib.redirect_stdout(output):
                self.assertEqual(sync.main(), 0)
            self.assertNotIn("SYNTHETIC_ONLY", output.getvalue())
            self.assertNotIn(str(source), output.getvalue())
            self.assertFalse((root / sync.PRIVATE_DIR).exists())
