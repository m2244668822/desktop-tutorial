import unittest
from tools.privacy_gate import APPROVED, violations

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
