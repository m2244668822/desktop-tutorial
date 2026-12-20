"""Test review mechanics, never claim actual independent review."""
import copy
import json
import tempfile
import unittest
from pathlib import Path
from review import (agreement, compare_ratings, frozen_records, make_packet,
                    rehearsal_report, split_records, validate_ratings, write_packet)


class ReviewTests(unittest.TestCase):
    def setUp(self):
        self.rows = frozen_records()
        self.dev, self.hold = split_records(self.rows)
        self.packet, self.mapping = make_packet(self.hold)
        self.a = [{"case_id": p["case_id"], "score": 2, "rationale": "synthetic test"}
                  for p in self.packet]

    def test_frozen_balanced_split(self):
        self.assertEqual((len(self.dev), len(self.hold)), (12, 12))
        self.assertFalse({r["id"] for r in self.dev} & {r["id"] for r in self.hold})
        for part in (self.dev, self.hold):
            self.assertEqual(len({(r["dimension"], r["expected_score"]) for r in part}), 12)
        self.assertEqual(split_records(list(reversed(self.rows))), (self.dev, self.hold))

    def test_packet_does_not_include_gold(self):
        for p in self.packet:
            self.assertEqual(set(p), {"case_id", "dimension", "task", "reference", "candidate"})
            self.assertNotIn(p["case_id"], {r["id"] for r in self.rows})
        self.assertEqual(make_packet(self.hold)[0], self.packet)

    def test_prepare_no_overwrite(self):
        with tempfile.TemporaryDirectory() as temp:
            dest = Path(temp) / "review"
            write_packet(dest)
            packet = json.loads((dest / "packet.json").read_text(encoding="utf-8"))
            template = json.loads((dest / "ratings-template.json").read_text(encoding="utf-8"))
            self.assertEqual(packet, self.packet)
            self.assertTrue(all(r["score"] is None and not r["rationale"] for r in template))
            with self.assertRaises(FileExistsError):
                write_packet(dest)

    def test_missing_ratings_rejected(self):
        with self.assertRaises(ValueError):
            validate_ratings(self.a[:-1], self.mapping)

    def test_duplicate_rating_rejected(self):
        ratings = copy.deepcopy(self.a)
        ratings[1]["case_id"] = ratings[0]["case_id"]
        with self.assertRaises(ValueError):
            validate_ratings(ratings, self.mapping)

    def test_unknown_case_rejected(self):
        ratings = copy.deepcopy(self.a)
        ratings[0]["case_id"] = "unknown"
        with self.assertRaises(ValueError):
            validate_ratings(ratings, self.mapping)

    def test_invalid_score_and_rationale_rejected(self):
        for key, value in (("score", True), ("score", 3), ("rationale", "")):
            ratings = copy.deepcopy(self.a)
            ratings[0][key] = value
            with self.assertRaises(ValueError):
                validate_ratings(ratings, self.mapping)

    def test_perfect_agreement(self):
        r = agreement([0, 1, 2], [0, 1, 2])
        self.assertEqual(r["exact_agreement"], 1)
        self.assertEqual(r["quadratic_weighted_kappa"], 1)

    def test_known_partial_agreement(self):
        r = agreement([0, 0, 1, 2], [0, 1, 1, 2])
        self.assertEqual(r["exact_agreement"], 0.75)
        self.assertEqual(r["quadratic_weighted_kappa"], 0.8)

    def test_reverse_agreement(self):
        r = agreement([0, 1, 2], [2, 1, 0])
        self.assertEqual(r["quadratic_weighted_kappa"], -1)

    def test_undefined_kappa(self):
        r = agreement([2, 2], [2, 2])
        self.assertEqual(r["exact_agreement"], 1)
        self.assertIsNone(r["quadratic_weighted_kappa"])
        self.assertIsNotNone(r["kappa_undefined_reason"])

    def test_invalid_pairs(self):
        for a, b in (([], []), ([1], [1, 2]), ([True], [1])):
            with self.assertRaises(ValueError):
                agreement(a, b)

    def test_counterexamples_and_independence(self):
        b = copy.deepcopy(self.a)
        b[0]["score"] = 0
        result = compare_ratings(self.mapping, self.a, b)
        self.assertEqual(len(result["disagreements"]), 1)
        self.assertEqual(result["disagreements"][0]["distance"], 2)
        self.assertEqual(len(result["provisional_label_comparison"]["a"]["overaccepted_nonfull_cases"]), 8)
        self.assertTrue(result["independence_status"].startswith("UNVERIFIED"))

    def test_real_evidence_stays_unknown(self):
        report = rehearsal_report()
        self.assertEqual(report["independent_human_ratings"]["pairs"], 0)
        self.assertIsNone(report["independent_human_ratings"]["kappa"])
        self.assertTrue(report["real_holdout_status"].startswith("NOT_AVAILABLE"))


if __name__ == "__main__":
    unittest.main()
