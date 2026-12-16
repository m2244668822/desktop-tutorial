import contextlib
import io
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))

import agent_self_learning


class AgentSelfLearningShimTests(unittest.TestCase):
    def test_analysis_error_returns_nonzero_and_writes_readable_stderr(self):
        module = types.ModuleType("agent_self_learning_upgraded")

        class FailingLearner:
            def advanced_analyze(self):
                raise RuntimeError("analysis unavailable")

        module.AgentSelfLearningEnhanced = FailingLearner
        stderr = io.StringIO()
        with patch.dict(sys.modules, {"agent_self_learning_upgraded": module}), contextlib.redirect_stderr(stderr):
            exit_code = agent_self_learning.main()

        self.assertEqual(exit_code, 1)
        self.assertIn("[ERROR]", stderr.getvalue())
        self.assertIn("RuntimeError: analysis unavailable", stderr.getvalue())

    def test_import_error_returns_nonzero_and_writes_readable_stderr(self):
        stderr = io.StringIO()
        with patch.dict(sys.modules, {"agent_self_learning_upgraded": None}), contextlib.redirect_stderr(stderr):
            exit_code = agent_self_learning.main()

        self.assertEqual(exit_code, 1)
        self.assertIn("ModuleNotFoundError", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
