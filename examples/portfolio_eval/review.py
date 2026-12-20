"""Rehearse paired annotation and agreement on the public R3 corpus.

The R3 labels are already public. This tool removes labels from a packet,
but it cannot make this corpus an independently blind or unseen holdout.
"""
import argparse
from collections import Counter
from fractions import Fraction
import hashlib
import json
from pathlib import Path

from validate import ROOT, load_records, validate

SCORES = (0, 1, 2)
DATASET = ROOT / "cases.jsonl"
# Freeze the input at R3. This is a Git blob SHA (not a secrecy mechanism).
FROZEN_BLOB = "9a1d07815a2fcba9d95e08a6e23ef1cae15b461d"
PACKET_FIELDS = ("dimension", "task", "reference", "candidate")
SEED = "portfolio-r4-rehearsal-v1"


def git_blob_sha(path):
    data = path.read_bytes()
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def frozen_records():
    if git_blob_sha(DATASET) != FROZEN_BLOB:
        raise ValueError("R3 frozen dataset changed; review a new version")
    records = load_records(DATASET)
    validate(records)
    return records


def split_records(records):
    validate(records)
    strata = {}
    for row in records:
        strata.setdefault((row["dimension"], row["expected_score"]), []).append(row)
    development, rehearsal = [], []
    for key in sorted(strata):
        pair = sorted(strata[key], key=lambda r: digest(SEED + ":" + r["id"]))
        development.append(pair[0])
        rehearsal.append(pair[1])
    return development, rehearsal


def make_packet(rows):
    packet, mapping = [], {}
    for row in rows:
        case_id = "Q" + digest(SEED + ":packet:" + row["id"])[:16]
        if case_id in mapping:
            raise ValueError("duplicate packet ID")
        mapping[case_id] = row
        packet.append({"case_id": case_id, **{k: row[k] for k in PACKET_FIELDS}})
    packet.sort(key=lambda row: row["case_id"])
    return packet, mapping


def validate_ratings(ratings, expected_ids):
    if not isinstance(ratings, list):
        raise ValueError("ratings must be a list")
    result = {}
    for row in ratings:
        if not isinstance(row, dict) or set(row) != {"case_id", "score", "rationale"}:
            raise ValueError("invalid rating fields")
        case_id, score = row["case_id"], row["score"]
        if not isinstance(case_id, str) or case_id not in expected_ids or case_id in result:
            raise ValueError("unknown or repeated rating ID")
        if type(score) is not int or score not in SCORES:
            raise ValueError("score must be integer 0, 1 or 2")
        if not isinstance(row["rationale"], str) or not row["rationale"].strip():
            raise ValueError("missing rating rationale")
        result[case_id] = score
    if set(result) != set(expected_ids):
        raise ValueError("incomplete ratings; no agreement metric calculated")
    return result


def agreement(left, right):
    """Exact agreement and quadratic-weighted Cohen's kappa for paired scores."""
    if (not left or len(left) != len(right)
            or any(type(n) is not int or n not in SCORES for n in [*left, *right])):
        raise ValueError("need complete paired ordinal scores")
    n = len(left)
    matrix = [[0] * 3 for _ in SCORES]
    for a, b in zip(left, right):
        matrix[a][b] += 1
    margins_a, margins_b = Counter(left), Counter(right)
    observed = Fraction(sum(matrix[i][j] * (i-j)**2 for i in SCORES for j in SCORES), n)
    expected = Fraction(sum(margins_a[i] * margins_b[j] * (i-j)**2
                            for i in SCORES for j in SCORES), n*n)
    kappa = None if expected == 0 else round(float(1 - observed / expected), 6)
    return {
        "pairs": n, "exact_matches": sum(matrix[i][i] for i in SCORES),
        "exact_agreement": round(sum(matrix[i][i] for i in SCORES) / n, 6),
        "quadratic_weighted_kappa": kappa,
        "confusion_matrix_rows_a_columns_b": matrix,
        "kappa_undefined_reason": "zero expected disagreement" if expected == 0 else None
    }


def compare_ratings(mapping, a, b):
    ids = sorted(mapping)
    if not ids:
        raise ValueError("empty packet")
    a, b = validate_ratings(a, ids), validate_ratings(b, ids)
    result = agreement([a[i] for i in ids], [b[i] for i in ids])
    result["disagreements"] = [
        {"case_id": i, "score_a": a[i], "score_b": b[i], "distance": abs(a[i]-b[i])}
        for i in ids if a[i] != b[i]
    ]
    # Provisional-label comparison is separate from inter-rater agreement.
    result["provisional_label_comparison"] = {
        side: {
            "exact_matches": sum(scores[i] == mapping[i]["expected_score"] for i in ids),
            "overaccepted_nonfull_cases": [i for i in ids if scores[i] == 2 and mapping[i]["expected_score"] < 2],
            "underaccepted_full_cases": [i for i in ids if scores[i] < 2 and mapping[i]["expected_score"] == 2],
        }
        for side, scores in (("a", a), ("b", b))
    }
    result["independence_status"] = "UNVERIFIED; tool cannot attest reviewer independence"
    return result


def rehearsal_report():
    records = frozen_records()
    dev, hold = split_records(records)
    packet, _ = make_packet(hold)
    return {
        "source_git_blob": FROZEN_BLOB,
        "source_records": len(records),
        "development_ids": sorted(r["id"] for r in dev),
        "rehearsal_ids": sorted(r["id"] for r in hold),
        "development_count": len(dev),
        "rehearsal_count": len(hold),
        "rehearsal_strata": len({(r["dimension"], r["expected_score"]) for r in hold}),
        "packet_fields": sorted(packet[0]),
        "real_holdout_status": "NOT_AVAILABLE: previously public corpus",
        "independent_human_ratings": {"status": "NOT_COLLECTED", "pairs": 0, "exact_agreement": None, "kappa": None},
        "simulated_formula_check": {
            "label": "SIMULATED arithmetic test, not reviewer data",
            "a": [0, 0, 1, 2],
            "b": [0, 1, 1, 2],
            **agreement([0, 0, 1, 2], [0, 1, 1, 2])
        }
    }


def write_packet(out):
    # A newly created directory prevents accidental replacement of reviewer files.
    out.mkdir(parents=True, exist_ok=False)
    _, hold = split_records(frozen_records())
    packet, _ = make_packet(hold)
    (out / "packet.json").write_text(json.dumps(packet, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    # No scores or gold key in the packet. Blank scores must be filled independently.
    template = [{"case_id": r["case_id"], "score": None, "rationale": ""} for r in packet]
    (out / "ratings-template.json").write_text(json.dumps(template, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("report")
    p = sub.add_parser("prepare")
    p.add_argument("directory", type=Path)
    p = sub.add_parser("compare")
    p.add_argument("ratings_a", type=Path)
    p.add_argument("ratings_b", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        write_packet(args.directory)
        return
    if args.command == "report":
        result = rehearsal_report()
    else:
        _, hold = split_records(frozen_records())
        _, mapping = make_packet(hold)
        result = compare_ratings(mapping,
                                 json.loads(args.ratings_a.read_text(encoding="utf-8")),
                                 json.loads(args.ratings_b.read_text(encoding="utf-8")))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
