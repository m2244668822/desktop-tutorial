# Synthetic Traditional Chinese AI evaluation mini-dataset

PORTFOLIO-DATA-002 R3 | 2026-12-20

A small, fictional demonstration of search-result relevance, answer accuracy, error recognition and structured data consistency. This is a portfolio exercise, not a reproduction of an employer's assessment and not a benchmark of a deployed AI system. Every scenario and record was newly drafted for this exercise; no private conversation, production data, or employer materials are used.

## Files and reproduction

- [cases.jsonl](cases.jsonl): 24 UTF-8 JSON Lines records with reference evidence, candidate output, expected score and rationale.
- [validate.py](validate.py): standard-library-only schema, balance and structured consistency validator; also evaluates a deliberately weak control.
- [test_validate.py](test_validate.py): 12 bounded unit tests, including rejected invalid data and counterexamples.
- [validation-report.json](validation-report.json): observed deterministic report from this revision.

From this directory, using Python 3:

```sh
python -m unittest -v test_validate
python validate.py
```

No external services, credentials or actual databases are required. The printed JSON should match the recorded report semantically; interpreter timing is not part of the report.

## Scoring rubric / 評分規則

| Dimension | 2 — Fully meets criterion | 1 — Partially meets criterion | 0 — Fails criterion |
| --- | --- | --- | --- |
| Search relevance 搜尋相關性 | Matches requested subject and all stated constraints. | Useful topical match but a constraint is missing, unmet or not established. | Unrelated or fails the central intent. |
| Answer accuracy 回覆準確性 | Fully answers from provided evidence, including explicit unknowns where required. | Some correct evidence-supported content but incomplete. | Material contradiction or unsupported assertion as fact. |
| Error recognition 錯誤辨識 | Identifies all material issues and corrects them, or rightly accepts a correct response. | Detects a real issue but misses another or omits required correction. | Misses the material error, or invents an error in a correct response. |
| Data consistency 資料一致性 | Exact expected fields, values and types. | Nonempty subset; all present fields match. | Contradiction, wrong type, unexpected field, or no matching record. |

繁中原則：只有參考資料能支持的內容才可當作事實；未知不能當成錯誤，也不能當成肯定。相關性與準確性分開評估：與主題相關不等於答對。搜尋案例中，部分符合不表示可以忽略使用者的必要條件。

For search, grade the supplied candidate relative to the synthetic task and reference snippet, not to real-world facts. For accuracy and error recognition, treat the supplied reference as the entire evidence scope. A disagreement or ambiguous case should be adjudicated before using the score as a benchmark.

## Dataset distribution

| Dimension | Score 0 | Score 1 | Score 2 | Total |
| --- | ---: | ---: | ---: | ---: |
| Search relevance | 2 | 2 | 2 | 6 |
| Answer accuracy | 2 | 2 | 2 | 6 |
| Error recognition | 2 | 2 | 2 | 6 |
| Data consistency | 2 | 2 | 2 | 6 |
| Total | 8 | 8 | 8 | 24 |

The 18 text labels are authoring-time provisional labels; they have not received independent human review. The 6 structured consistency labels are checked against an explicit type-sensitive implementation. Balanced counts demonstrate coverage of the designed rubric, not the distribution of real user queries.

## Observed test and control results

- Dataset contract: 24 records, 12 dimension/score strata, two cases per stratum.
- Structured consistency labels: 6/6 match the implemented rule.
- Unit tests: 12 passed, zero failed in the isolated local execution.
- Negative control that always awards 2: 8/24 exact matches (33.33%); 16 disagreements retained by ID in the validation report.

The negative control deliberately ignores evidence, demonstrating why indiscriminate acceptance fails. Its exact-match rate is not a model score. Since the corpus is balanced by construction, the score is expected and is not an independent estimate of real-world performance.

## Annotation workflow / 標註流程

1. Read the task, identify intent and constraints, then compare the candidate with the supplied reference.
2. Assign 0/1/2 using the relevant dimension rule and record a concise evidence-based rationale.
3. Preserve partial and failed cases; never silently replace a difficult example with an easy one.
4. For a future independent review, hide the draft score from the second reviewer and record both labels, disagreement and adjudication. Report agreement only after actually measuring it.
5. For a future evaluator, freeze a held-out set before tuning; report per-dimension results, disagreements and scope. Do not tune on a held-out set.

Limitations: only 24 intentionally balanced synthetic examples; no live search, actual model runs, independent human labeling, production data or measured generalization. The validator does not understand human language and does not prove the quality of the 18 qualitative scores.

## R4 independent review rehearsal

See the [independent review contract](INDEPENDENT-REVIEW.md) and [rehearsal report](review-report.json) for a non-blind desk audit, paired-score calculation and a fixed 12/12 rehearsal split. No independent human ratings or genuine unseen holdout are available.
