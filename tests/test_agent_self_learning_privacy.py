import contextlib
import io
import importlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))

import agent_self_learning_upgraded
from agent_system_upgrader import AgentSystemUpgrader


class AgentSelfLearningPrivacyTests(unittest.TestCase):
    def test_default_analysis_fails_closed_without_reading_files_or_memory_api(self):
        with patch.dict(sys.modules, {"local_memory_api": None}):
            importlib.reload(agent_self_learning_upgraded)
        learner = agent_self_learning_upgraded.AgentSelfLearningEnhanced()
        stderr = io.StringIO()
        with patch.dict(sys.modules, {"local_memory_api": None}), patch(
            "builtins.open", side_effect=AssertionError("file access is forbidden")
        ) as open_mock:
            with self.assertRaisesRegex(ValueError, "explicit_messages_required"):
                learner.advanced_analyze()
            with contextlib.redirect_stderr(stderr):
                exit_code = agent_self_learning_upgraded.main()

        self.assertEqual(exit_code, 2)
        self.assertIn("explicit_messages_required", stderr.getvalue())
        open_mock.assert_not_called()

    def test_explicit_synthetic_messages_are_analyzed_without_file_access(self):
        learner = agent_self_learning_upgraded.AgentSelfLearningEnhanced()
        messages = [
            {"role": "user", "content": "How does machine learning work?"},
            {"role": "assistant", "content": "A neural model learns patterns."},
        ]
        output = io.StringIO()
        with patch(
            "builtins.open", side_effect=AssertionError("file access is forbidden")
        ) as open_mock, contextlib.redirect_stdout(output):
            result = learner.advanced_analyze(messages=messages, limit=50)

        self.assertEqual(result["messages_count"], 2)
        self.assertGreater(result["domain_analysis"]["AI/機器學習"], 0)
        self.assertIn("已加載 2 條對話", output.getvalue())
        open_mock.assert_not_called()

    def test_messages_and_limit_are_validated(self):
        learner = agent_self_learning_upgraded.AgentSelfLearningEnhanced()
        with self.assertRaisesRegex(TypeError, "messages_must_be_a_list"):
            learner.advanced_analyze(messages=( {"role": "user"}, ))
        with self.assertRaisesRegex(TypeError, "message_items_must_be_dicts"):
            learner.advanced_analyze(messages=["not a message"])
        with self.assertRaisesRegex(TypeError, "message_content_must_be_text"):
            learner.advanced_analyze(messages=[{"role": "user", "content": ["private"]}])
        with self.assertRaisesRegex(ValueError, "limit_must_be_a_positive_integer"):
            learner.advanced_analyze(0, messages=[])
        with self.assertRaisesRegex(ValueError, "limit_must_be_a_positive_integer"):
            learner.advanced_analyze(True, messages=[])

    def test_upgrader_never_overwrites_or_creates_analyzer_and_reports_blocked(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "agent_self_learning_upgraded.py"
            target.write_text("user-owned sentinel\n", encoding="utf-8")

            upgrader = AgentSystemUpgrader()
            upgrader.base_dir = root
            upgrader.upgrade_log = root / "logs" / "upgrade.log"
            with contextlib.redirect_stdout(io.StringIO()):
                upgrader._upgrade_learning_system()
            self.assertEqual(target.read_text(encoding="utf-8"), "user-owned sentinel\n")

            target.unlink()
            with patch.object(upgrader, "_create_hat_agent_enhanced"), patch.object(
                upgrader, "_upgrade_performance_system"
            ), patch.object(upgrader, "_create_agent_coordinator"), patch.object(
                upgrader, "_add_advanced_features"
            ), contextlib.redirect_stdout(io.StringIO()):
                result = upgrader.upgrade_all_agents()

            self.assertFalse(target.exists())
            self.assertFalse(result["success"])
            self.assertTrue(
                any("learning_upgrader_blocked_manual_review" in error for error in result["errors"])
            )


if __name__ == "__main__":
    unittest.main()
