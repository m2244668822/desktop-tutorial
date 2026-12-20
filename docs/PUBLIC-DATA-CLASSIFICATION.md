# Public data classification and sample audit

PORTFOLIO-DATA-002 R2 | 2026-12-20

This review uses R1 revision `8ff9a3294e3cffe5566082850a17ac2d13bc5d1e` and the targeted privacy cleanup in PR #65. It applies the [public data boundary](PUBLIC-DATA-BOUNDARY.md) and [quality checklist](PUBLIC-DATA-QUALITY-CHECKLIST.md). It is not a repository-wide privacy certification.

## Publication decisions

These are release rules for data types, not a claim that all existing files of a given type are safe. If an item's contents, authorization, or provenance are uncertain, withhold it from new publication until reviewed.

| Class | Data type | Decision and minimum evidence |
| --- | --- | --- |
| A — Public | Generic engineering methods and evaluation rubrics | Publish after checking relevance, accuracy, provenance and absence of private content. |
| A — Public | Reviewed synthetic fixtures and their aggregate validation results | Label synthetic; record revision, sample size, checks and limitations. |
| A — Public | Reviewed test definitions and verification workflow | Describe what they test; claim a pass only for a recorded execution. |
| A — Public | Approved résumé information | Retain only in the approved résumé context; do not reproduce identifiers in unrelated examples. |
| B — De-identify first | Historical project reports and task notes | Review individually; retain methods, outcomes and limitations; remove private contextual detail. |
| B — De-identify first | Evaluation examples derived from real interactions | Prefer newly written synthetic examples. Do not publish raw original conversations. |
| B — De-identify first | Aggregate metrics and screenshots | Check provenance, units, sample scope and re-identification risk; withhold uncertain claims. |
| C — Private only | Raw conversations, personal memory, live profiles and private records | Keep in authorized private storage; never use as public portfolio inputs. |
| C — Private only | Credentials, unreviewed exports, private identifiers and live runtime outputs | Do not publish or copy into review findings. |
| C — Private only | Third-party confidential or restricted information | Withhold unless independently authorized for the intended use; prefer synthetic material. |

Class B is a transformation candidate, not authorization to publish the original. Class C is a firm boundary. Unknown content is not automatically Class A.

## Inventory scope

The prior complete tree listing for main plus the two R1 document changes gives 1,041 tracked blobs at the R1 baseline. The following are mutually exclusive metadata buckets, assigned by directory (vendor first); they are queues for review, not privacy classifications:

| Inventory bucket | Tracked blobs |
| --- | ---: |
| Vendor files | 360 |
| Reports | 53 |
| Records | 7 |
| Tests | 91 |
| Documentation | 85 |
| Other | 445 |
| Total | 1,041 |

Only nine selected source documents, test definitions and fixture/workflow files were read in this round. Remaining blobs, third-party licensing, historical commits and external copies were not comprehensively reviewed. No raw private data or credentials were opened for this audit.

## Portfolio evidence candidates

| Evidence | Classification and quality decision |
| --- | --- |
| [Synthetic SQLite fixture generator](../tools/create_sqlite_fixture.py) | A for the reviewed synthetic example; local fixture validation performed below. |
| [Collaboration training contract tests](../tests/test_agent_collaboration_training_contract.py) | A candidate: four test definitions inspected; execution not performed in R2. |
| [Memory conflict resolution tests](../tests/test_memory_conflict_resolution.py) | A candidate: five test definitions inspected; execution not performed in R2. |
| [Showcase verification workflow](../.github/workflows/verify-showcase.yml) | A candidate: configured verification steps inspected; CI and migration not executed in R2. |
| [Historical learning summary](../FINAL_LEARNING_REPORT.txt) | Reviewed historical de-identified summary; internal scores are not independently verified model performance. |
| [Data tracking tiers](DATA_TRACKING_TIERS.md) | Governance reference; older retention guidance does not override the public data boundary. |

## Bounded synthetic fixture validation

Read the fixture generator at the R1 revision (blob `93e7106d9fa319940da05cbaea1f17b529126add`), generated a new database in an isolated temporary working directory, and opened only that generated database read-only for validation.

| Check | Observed result |
| --- | --- |
| Expected table and row counts | PASS — 5 tables, 11 rows (3, 2, 2, 2, 2) |
| Primary key uniqueness within each table | PASS |
| Null or blank values across generated rows | PASS — 0 |
| Timezone-aware timestamps | PASS |
| Signal weights in range 0–1 | PASS |
| SQLite integrity check | PASS |

This demonstrates basic fixture validation, not a model benchmark, search relevance evaluation, production data audit or successful migration. Timestamp values are generated at execution time, so this is a content-invariant check rather than a byte-identical reproduction. The generated database is not included in the candidate commit.

## Next review decisions

1. Keep the existing boundary and approved public evidence; do not expand publication by default.
2. Review historical documents by purpose and provenance before proposing minimal redactions or public summaries.
3. Build a separate, clearly synthetic AI evaluation dataset with explicit labels, rubric, expected results, ambiguity cases and a reproducible measurement.
4. Require review and applicable CI before any merge. Handle historical exposure and access changes only in a separate authorized procedure.

For future reviews, retain only a non-sensitive artifact reference, classification, scope, check result, evidence revision, limitation and next action. Do not include sensitive excerpts or values.
