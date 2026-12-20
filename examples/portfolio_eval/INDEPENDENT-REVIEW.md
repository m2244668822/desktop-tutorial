# Independent review contract / 獨立盲評契約

PORTFOLIO-DATA-002 R4 | 2026-12-20

## Evidence status

The R3 corpus and provisional labels were already published in candidate revision `41da350a7670875d3c1a47c5854bead80b91bc6a`. A deterministic 12/12 development/rehearsal split demonstrates mechanics only. It is **not** an unseen test set. Human reviews have not been collected; independent agreement, adjudication, generalization and real holdout results remain unknown.

### Rehearsal tools

- [review.py](review.py): freeze and split R3, generate a label-free packet, validate paired scores, report agreement and disagreements.
- [test_review.py](test_review.py): 14 new tests for the review contract.
- [review-report.json](review-report.json): actual deterministic execution report, with clearly simulated arithmetic checks.

From this directory:

```sh
python -m unittest -v test_validate test_review
python review.py report
python review.py prepare review-local
```

The last command creates a new local directory with a packet and blank rating template. Keep it outside Git staging; do not commit reviewer files. Give each reviewer a separate copy of the packet and template, without the label key, provisional rationales, or other reviewer's work. After both sets are complete, a coordinator may run `python review.py compare path-to-ratings-a.json path-to-ratings-b.json` locally. Do not publish unreviewed rationales or reviewer identities. The tool cannot verify reviewer independence, access history or whether a reviewer looked at the public R3 labels.

## Desk audit of all 24 labels (not independent)

AI-assisted non-blind desk review against the R3 rubric. No label changes were made. Six structured cases have deterministic rule checks; the other 18 remain provisional, including four qualitative calibration candidates that should be prioritized for independent adjudication.

| Case | Draft score | Desk-review observation | Status |
| --- | ---: | --- | --- |
| S01 | 2 | Location, day and hours match. | Provisional |
| S02 | 2 | Cost, delivery format and level match. | Provisional |
| S03 | 1 | Explicit no-reservation constraint fails; partial relevance under current rubric, but a hard-filter policy may require 0. | Calibrate |
| S04 | 1 | Practice-file availability unknown; distinguish unknown from explicitly absent. | Calibrate |
| S05 | 0 | Topic and time do not match. | Provisional |
| S06 | 0 | Paid paper books do not meet free ebook intent. | Provisional |
| A01 | 2 | Time and venue match source. | Provisional |
| A02 | 2 | Reservation status matches. | Provisional |
| A03 | 1 | Loan period correct; renewal count omitted. | Provisional |
| A04 | 1 | Date correct; missing explicitly requested unknown ticket status. Clarify completeness versus accuracy. | Calibrate |
| A05 | 0 | Deadline contradicts reference. | Provisional |
| A06 | 0 | Unsupported claim of supplied materials. | Provisional |
| E01 | 2 | Error recognized and corrected. | Provisional |
| E02 | 2 | Correct response correctly accepted. | Provisional |
| E03 | 1 | One of two errors detected. | Provisional |
| E04 | 1 | Unsupported claim detected but required concrete correction absent. Clarify correction requirement. | Calibrate |
| E05 | 0 | Direct contradiction accepted. | Provisional |
| E06 | 0 | Correct answer rejected and new error introduced. | Provisional |
| C01 | 2 | Exact typed fields. | Rule checked |
| C02 | 2 | Exact typed fields. | Rule checked |
| C03 | 1 | Correct nonempty subset, missing field. | Rule checked |
| C04 | 1 | Correct nonempty subset, missing field. | Rule checked |
| C05 | 0 | Value contradiction. | Rule checked |
| C06 | 0 | Boolean versus integer type mismatch. | Rule checked |

The desk review is not a second independent annotation. Do not infer agreement from matching the authoring-time rubric or use the flagged four cases to tune an alleged held-out set.

## Contract for a genuine future blind review

1. **Freeze:** create a new synthetic-only corpus that was never published or used for tuning. Set dimensions, eligibility, score rules, split policy and version before evaluation. Keep the holdout items and reference labels under authorized separate access. Record hashes and split membership privately; do not reveal item identities or gold labels in public reports.
2. **Separate roles:** coordinator manages the private key and score rubric; at least two independent consenting reviewers rate the same cases without gold labels, provisional rationales, each other's results, or discussion before both submissions are locked. Record exposure declarations and conflicts; replace exposed cases prospectively, not after observing scores.
3. **Capture:** opaque case ID, integer score 0/1/2, evidence-based rationale, reviewer pseudonym in the private ledger, rubric revision and submission revision. Missing or invalid scores block paired metrics. Keep real identities and unreviewed rationale text out of the public repository.
4. **Measure:** compute exact paired agreement and quadratic-weighted Cohen's kappa; report paired count, confusion matrix, label distribution, disagreements and undefined results. Compare to provisional gold separately, not as inter-rater agreement. A small sample produces uncertain estimates; no universal threshold is assumed.
5. **Adjudicate:** preserve both original scores and disagreement reasons. An independent adjudicator reviews contested items after scoring is locked, records a separate final decision, and marks ambiguity or rubric defect. Do not silently overwrite initial labels.
6. **Evaluate:** tune using development data only, then freeze the evaluator and test once on the untouched holdout. Retain rejected and partial cases, including false acceptance, false rejection and two-point disagreements. A later change requires new versioned evaluation; no test-set tuning.
7. **Publish:** only approved aggregate results, synthetic examples and limitations. Never publish prohibited private inputs merely to document an error.

## Agreement metric and failure policy

Exact agreement = number of identical paired scores divided by the number of pairs.

For ordinal labels 0, 1, 2, quadratic-weighted Cohen's kappa is 1 minus observed weighted disagreement divided by expected weighted disagreement from the two marginal score distributions. Weight is proportional to squared score distance, so 0 versus 2 costs more than 0 versus 1. If expected disagreement is zero, report undefined, not a fabricated 1. Missing pairs, duplicate IDs, unknown IDs and invalid ratings are rejected.

Observed executable checks: 26 unit tests passed (12 R3 + 14 R4). The simulated arithmetic example with four pairs gives exact agreement 0.75 and quadratic-weighted kappa 0.8; it proves only arithmetic behavior. Human reviewer pair count is 0; real human exact agreement and kappa are null. The 12-case rehearsal split is stratified across all 12 dimension/score cells, with one case per cell in each split, and no overlapping IDs.

Retain counterexamples as first-class records. Overaccepting a provisional non-full case or underaccepting a provisional full case is flagged for review, not called a model error until the reference label is adjudicated. The existing R3 negative-control failures remain intact.
