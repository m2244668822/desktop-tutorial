# R3 privacy prevention

Generated personalization belongs in `config/agent_profiles/.local/` and must not be staged or uploaded. The tracked snapshots are generic examples with approved blob IDs. Changes to those examples require explicit review of both content and gate policy.

Run `python3 tools/privacy_gate.py` before committing. To opt into the local hook, first inspect existing hooks and preserve any existing hook configuration; on POSIX run `chmod +x .githooks/pre-commit` then `git config --local core.hooksPath .githooks` only if it will not replace existing safeguards. Hooks can be bypassed, and CI runs after upload. Do not upload private content to test the gate; use synthetic fixtures in temporary repositories only.

Run `python -m unittest discover -s tests -p 'test_*privacy*.py'` and `python -m unittest discover -s tests -p 'test_private_instruction_sync.py'`. Verify existing runtime consumers and Windows permissions before rollout. Never copy legacy personalized files into tracked examples. Restrict local access; ignore rules are not encryption. No history remediation or visibility changes are part of this PR.

Remaining: enforce required checks, review other export/sync entry points, validate loader behavior, configure pre-upload controls on all clients, and assess binary/semantic data separately.
