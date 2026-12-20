"""Validate the synthetic evaluation set; run a deliberately weak control."""
from collections import Counter
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
DIMENSIONS = {"search": "S", "accuracy": "A", "error_detection": "E", "consistency": "C"}
FIELDS = {"id", "dimension", "task", "reference", "candidate",
          "expected_score", "rationale", "source_type"}


def load_records(path=ROOT / "cases.jsonl"):
    return [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]


def consistency_score(reference, candidate):
    if not candidate or set(candidate) - set(reference):
        return 0
    if any(type(v) is not type(reference[k]) or v != reference[k]
           for k, v in candidate.items()):
        return 0
    return 2 if set(candidate) == set(reference) else 1


def validate(records):
    seen = set()
    coverage = Counter()
    for row in records:
        if not isinstance(row, dict) or set(row) != FIELDS:
            raise ValueError("unexpected or missing record fields")
        dimension = row["dimension"]
        if not isinstance(dimension, str) or dimension not in DIMENSIONS:
            raise ValueError("unknown dimension")
        case_id = row["id"]
        if (not isinstance(case_id, str)
                or not re.fullmatch(DIMENSIONS[dimension] + r"[0-9]{2}", case_id)
                or case_id in seen):
            raise ValueError("invalid or duplicate case ID")
        seen.add(case_id)
        if row["source_type"] != "synthetic":
            raise ValueError("only synthetic records are accepted")
        for key in ("task", "rationale"):
            if not isinstance(row[key], str) or not row[key].strip():
                raise ValueError("empty task or rationale")
        score = row["expected_score"]
        if type(score) is not int or score not in (0, 1, 2):
            raise ValueError("invalid gold score")
        if dimension == "consistency":
            for key in ("reference", "candidate"):
                value = row[key]
                if (not isinstance(value, dict) or not value
                        or any(not isinstance(k, str) or not k.strip()
                               or type(v) not in (str, int, bool)
                               for k, v in value.items())):
                    raise ValueError("invalid structured record")
            if consistency_score(row["reference"], row["candidate"]) != score:
                raise ValueError("consistency gold score contradicts rule")
        else:
            for key in ("reference", "candidate"):
                if not isinstance(row[key], str) or not row[key].strip():
                    raise ValueError("empty reference or candidate")
        coverage[dimension, score] += 1
    if coverage != Counter({(d, s): 2 for d in DIMENSIONS for s in (0, 1, 2)}):
        raise ValueError("expected two cases per dimension and score")
    return coverage


def report(records):
    coverage = validate(records)
    # Negative control: accept every candidate, regardless of evidence.
    # This is not an AI model evaluation or a meaningful scoring algorithm.
    errors = [r["id"] for r in records if r["expected_score"] != 2]
    count = len(records)
    correct = count - len(errors)
    return {
        "schema_version": 1,
        "source_type": "synthetic",
        "record_count": count,
        "coverage": {d: {str(s): coverage[d, s] for s in (0, 1, 2)} for d in DIMENSIONS},
        "structured_consistency_labels_checked": sum(r["dimension"] == "consistency" for r in records),
        "qualitative_labels_independently_reviewed": False,
        "control": {
            "name": "always_full_credit",
            "prediction": 2,
            "exact_matches": correct,
            "total": count,
            "exact_match_fraction": round(correct / count, 6),
            "by_dimension": {
                d: {"exact_matches": sum(r["dimension"] == d and r["expected_score"] == 2 for r in records),
                    "total": sum(r["dimension"] == d for r in records)}
                for d in DIMENSIONS
            },
            "incorrect_case_ids": errors
        },
        "limitations": [
            "Gold labels drafted for a synthetic demonstration; no independent human inter-rater review.",
            "Text relevance, factual accuracy and error-detection labels are not automatically judged.",
            "The control deliberately ignores evidence; its score is not model performance."
        ]
    }


if __name__ == "__main__":
    print(json.dumps(report(load_records()), ensure_ascii=False, indent=2))
