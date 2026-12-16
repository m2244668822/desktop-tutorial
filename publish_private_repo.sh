#!/usr/bin/env bash
set -euo pipefail

# Usage:
#   TREVOR_PUBLISH_AUTHORIZED=1 ./publish_private_repo.sh --confirm-private-target <github-private-repo-url>

CONFIRM_PRIVATE=0
REMOTE_URL=""
for arg in "$@"; do
  case "$arg" in
    --confirm-private-target)
      CONFIRM_PRIVATE=1
      ;;
    *)
      if [[ -z "$REMOTE_URL" ]]; then
        REMOTE_URL="$arg"
      fi
      ;;
  esac
done

if [[ -z "$REMOTE_URL" || "$CONFIRM_PRIVATE" != "1" || "${TREVOR_PUBLISH_AUTHORIZED:-0}" != "1" ]]; then
  echo "Publish blocked (fail-closed): explicit authorization and --confirm-private-target are required." >&2
  echo "Usage: TREVOR_PUBLISH_AUTHORIZED=1 $0 --confirm-private-target <github-private-repo-url>" >&2
  exit 1
fi

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Not a git repository" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

resolve_python() {
  for cand in "$REPO_ROOT/.venv/Scripts/python.exe" "$REPO_ROOT/.venv/bin/python" python3 python; do
    if command -v "$cand" >/dev/null 2>&1 && "$cand" -c "import sys" >/dev/null 2>&1; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

PY="$(resolve_python || true)"
if [[ -z "$PY" ]]; then
  echo "Publish blocked: Python interpreter unavailable for privacy/secret preflight." >&2
  exit 1
fi

echo "Running pre-publish privacy and secret gates..."
"$PY" tools/privacy_gate.py
"$PY" tools/scan_secrets.py

if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "$REMOTE_URL"
else
  git remote add origin "$REMOTE_URL"
fi

echo "Pushing main + collaboration branches..."
git push -u origin main
git push origin codex/backend-mainline codex/frontend-showcase codex/db-migration-postgres

echo "Done. Verify this GitHub repository remains PRIVATE (script never alters visibility)."
