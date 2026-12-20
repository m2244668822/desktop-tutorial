# AI Agent Collaboration & Data Quality Portfolio

This repository documents an AI-assisted engineering workspace, with examples of agent collaboration, data validation, memory consistency, and public-data governance.

**My role:** I define requirements, organize workflows, review outputs, provide feedback, and evaluate whether results meet the intended goals. AI-assisted tools support implementation, debugging, and testing. This is a personal learning and portfolio project, not a claim of production deployment or independent authorship of every component.

## Selected work

| Area | What to inspect | Evidence available |
| --- | --- | --- |
| AI collaboration | [Collaboration training contract tests](tests/test_agent_collaboration_training_contract.py) | Four test cases covering training rules, audit events, review content, and Markdown validation. |
| Data consistency | [Memory conflict resolution tests](tests/test_memory_conflict_resolution.py) | Five test cases covering preference conflicts, restrictive rules, normalization, and conversation deduplication. |
| Data validation | [Showcase verification workflow](.github/workflows/verify-showcase.yml) | A configured synthetic SQLite fixture, PostgreSQL migration, and strict verification workflow. |
| Privacy and data quality | [Public data boundary](docs/PUBLIC-DATA-BOUNDARY.md) and [quality checklist](docs/PUBLIC-DATA-QUALITY-CHECKLIST.md) | Publication rules, review criteria, and evidence requirements. |
| Reflective learning | [Historical learning summary](FINAL_LEARNING_REPORT.txt) | A de-identified historical summary with limitations; not an independent model benchmark. |

The test files and workflow describe what can be checked. Their presence does not establish that the tests pass at the current revision. Historical metrics are not presented as current performance.

## How I approach AI work

1. Define the task and acceptance criteria.
2. Collect authorized evidence and distinguish observations from assumptions.
3. Review AI-generated outputs for relevance, accuracy, consistency, and privacy.
4. Record errors and limitations; propose a bounded correction.
5. Verify the correction against the original criteria before reporting success.

Areas of interest include AI response evaluation, search relevance, data annotation, information verification, and agent workflow quality.

[A synthetic Traditional Chinese evaluation mini-dataset](examples/portfolio_eval/README.md) demonstrates a three-level rubric, 24 cases, bounded validation and a deliberately weak negative control. The qualitative labels are provisional; no model-performance claim is made.

## Public data policy

This repository is a technical showcase rather than a personal data export. Raw conversations, private records, live configuration secrets, and unreviewed runtime outputs are outside the public-data boundary. See the [publication rules](docs/PUBLIC-DATA-BOUNDARY.md) and [data tracking tiers](docs/DATA_TRACKING_TIERS.md). Historical revisions have not been comprehensively audited. See the [public data classification and sample audit](docs/PUBLIC-DATA-CLASSIFICATION.md) for release decisions and a bounded synthetic fixture validation.

## About the candidate

- [Chinese résumé](陳品瑜_履歷.md)
- [Chinese platform application résumé](陳品瑜_平台申請簡歷.md)

## 中文摘要

這是我的 AI 協作與資料品質作品集，展示需求拆解、智能體工作流、資料一致性、測試契約及公開資料治理。我負責需求規劃、成果審閱、回饋與驗收；程式實作與測試使用 AI 工具協作。文件中的歷史紀錄與現行驗證結果分開呈現，不以內部評分宣稱模型能力。
