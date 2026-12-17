# R3 privacy prevention

Generated personalization belongs in `config/agent_profiles/.local/` and must not be staged or uploaded. The tracked snapshots are generic examples with approved blob IDs. Changes to those examples require explicit review of both content and gate policy.

## Local hooks & pending-push history protection

- `.githooks/pre-commit` (mode `100755`) runs `tools/privacy_gate.py` against the Git index.
- `.githooks/pre-push` (mode `100755`) runs `tools/privacy_gate.py --pre-push` against all pending-push commits before `tools/agent_git_autopilot.py guard`.
- Both hooks resolve a working Python interpreter across POSIX and Windows (skipping non-functional store stubs) and fail closed if Python is unavailable.
- To opt into local hooks, inspect existing hooks first and preserve any existing safeguards; then run `git config --local core.hooksPath .githooks`. Hooks can still be bypassed (`--no-verify`), and CI runs after upload.

## Inbox auto-commit isolation

- `services/inbox_executor/src/inbox_commit_guard.js` enforces preflight staged-index checks, `git commit --only -- 智能體/chatgpt-inbox.md`, post-commit path verification, and pre-push unpushed-diff scope verification so `sync.js` cannot sweep unrelated staged files into an automated commit or push.

## Cross-platform sync & private directory isolation

- `tools/sync_workspace_windows.ps1` (robocopy) and `tools/sync_ssd_to_hdd.sh` (rsync) both exclude `config/agent_profiles/.local`, `.env`, and `.env.local` from sync and dry-run verification.
- `tools/check_case_collisions.py` skips `config/agent_profiles/.local` and `.git` so private filenames are not exported into collision reports.
- `tools/sync_chatgpt_custom_instructions.py` restricts `.local/` permissions via `chmod 0o700` on POSIX and `icacls` user-only ACLs on Windows.

## Publish authorization & least privilege

- `config/privacy_publish_policy.json` and `tools/publish_authorization.py` enforce deny-by-default, least-privilege scopes (`read_only`, `inbox_writeback`, `public_snapshot_publish`) and unconditionally reject private/local paths.
- `publish_private_repo.sh` fails closed without explicit `TREVOR_PUBLISH_AUTHORIZED=1 --confirm-private-target` and runs `privacy_gate.py` + `scan_secrets.py` before pushing.
- `.github/workflows/verify-showcase.yml` pins `permissions: { contents: read }`, and `.github/workflows/trevor-required.yml` checks both Git index and PR commit history (`--commits base..head`).

## Verification & remaining risks

Run:
- `python -m unittest discover -s tests -p 'test_*privacy*.py'`
- `python -m unittest discover -s tests -p 'test_private_instruction_sync.py'`
- `python -m unittest tests/test_inbox_executor_e2e.py`

Do not upload private content to test the gate; use synthetic fixtures in temporary repositories only. Passing tests does not guarantee comprehensive security: hooks can be bypassed, ignore rules are not encryption, historical commits already on remote branches are not rewritten, and repository visibility is never modified automatically.
