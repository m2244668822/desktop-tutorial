# Public data quality checklist

Scope: public portfolio documentation and approved demonstration data only. This checklist complements [Public data and privacy boundary](PUBLIC-DATA-BOUNDARY.md); it does not authorize publishing private state or changing access controls.

## Review sequence

| Check | Acceptance criterion | Evidence to retain |
| --- | --- | --- |
| Purpose | Each public item has a clear portfolio or technical purpose. | Path and short rationale. |
| Provenance | Source and revision are known, or the item is explicitly marked synthetic or historical. | Source type, revision, review date. |
| Privacy | No raw private conversations, profiles, credentials, household or health records, private identifiers, or unreviewed exports. Use synthetic examples. | Redacted review outcome only; never record sensitive values. |
| Accuracy | Factual claims match the cited evidence; uncertain claims are labeled. | Source reference and claim status. |
| Completeness | Required fields exist for the intended example; missing values are distinguished from unknown values. | Field checklist or validation result. |
| Consistency | IDs and labels are coherent; duplicate records are identified within the reviewed sample. | Sample scope and duplicate count, if actually measured. |
| Reproducibility | Evaluation steps, fixture type, and acceptance criteria are documented. | Test reference, revision, run status. |
| Navigation | Relative links resolve at the candidate revision. | Checked links and unresolved targets. |
| Publication | Review the changed files and applicable checks before merging. | Review and CI status; no assumed passes. |

## Status vocabulary

- **PASS**: the criterion was tested within a stated scope and passed.
- **FAIL**: the criterion was tested and failed.
- **UNKNOWN**: evidence is absent, insufficient, or the check was not executed.
- **NOT APPLICABLE**: the criterion does not apply; record why.
- **HISTORICAL**: describes an earlier revision or report, not a current measurement.

## Minimal review record

Use one record per reviewed artifact or defined sample. Record only reviewed public metadata.

| Field | Example (synthetic) |
| --- | --- |
| Artifact | `examples/sample.json` (illustrative path only) |
| Source type | Synthetic fixture |
| Revision | Candidate commit |
| Scope | 10 synthetic records |
| Checks | Required fields, consistency, privacy review |
| Result | UNKNOWN until checked |
| Limitation | No production data reviewed |
| Next action | Validate sample and retain redacted outcome |

## Initial candidate baseline

- PR #65 was a targeted current-tree privacy cleanup, not a complete historical audit.
- The portfolio README points to test definitions and a configured verification workflow, not a new successful test run.
- Runtime logs and observability reports are governed by [data tracking tiers](DATA_TRACKING_TIERS.md); an absent generated report is not a broken production service by itself.
- Existing approved résumé contact details are limited to their approved context. No new personal identifiers are needed in examples.
- Repository-wide content review, historical exposure assessment, dataset coverage measurement and licensing review remain separate, uncompleted work.

Do not expand the public dataset merely to increase its size. Prefer a small, documented, synthetic sample that demonstrates one reproducible quality check.
