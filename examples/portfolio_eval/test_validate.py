"""Bounded, deterministic checks for the dataset contract and negative control."""
import copy
import unittest
from validate import consistency_score, load_records, report, validate


class DatasetTests(unittest.TestCase):
    def setUp(self):
        self.records = load_records()

    def reject(self, edit):
        altered = copy.deepcopy(self.records)
        edit(altered)
        with self.assertRaises(ValueError):
            validate(altered)

    def test_expected_coverage(self):
        self.assertEqual(len(validate(self.records)), 12)
        self.assertEqual(len(self.records), 24)

    def test_duplicate_id(self):
        self.reject(lambda rows: rows[1].update(id=rows[0]["id"]))

    def test_missing_field(self):
        self.reject(lambda rows: rows[0].pop("rationale"))

    def test_boolean_is_not_score(self):
        self.reject(lambda rows: rows[0].update(expected_score=True))

    def test_unknown_dimension(self):
        self.reject(lambda rows: rows[0].update(dimension="unknown"))

    def test_non_synthetic_origin(self):
        self.reject(lambda rows: rows[0].update(source_type="unreviewed"))

    def test_blank_rationale(self):
        self.reject(lambda rows: rows[0].update(rationale=" "))

    def test_unbalanced_coverage(self):
        self.reject(lambda rows: rows.pop())

    def test_incorrect_consistency_gold(self):
        self.reject(lambda rows: rows[-1].update(expected_score=2))

    def test_consistency_distinguishes_boolean_and_integer(self):
        self.assertEqual(consistency_score({"n": 1}, {"n": True}), 0)

    def test_consistency_partial_and_extra(self):
        self.assertEqual(consistency_score({"n": 1, "s": "x"}, {"n": 1}), 1)
        self.assertEqual(consistency_score({"n": 1}, {"n": 1, "extra": 1}), 0)
        self.assertEqual(consistency_score({"n": 1}, {"n": 2}), 0)

    def test_negative_control_keeps_errors(self):
        result = report(self.records)["control"]
        self.assertEqual(result["exact_matches"], 8)
        self.assertEqual(len(result["incorrect_case_ids"]), 16)
        self.assertEqual(result["exact_match_fraction"], 0.333333)
        self.assertIn("C06", result["incorrect_case_ids"])


if __name__ == "__main__":
    unittest.main()
