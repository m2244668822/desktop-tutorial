"""Deny-by-default data publish authorization and least-privilege gate."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.privacy_gate import APPROVED, index_entries, violations

DEFAULT_POLICY_PATH = ROOT / "config" / "privacy_publish_policy.json"


def _normalize_rel_path(raw: str) -> str:
    cleaned = str(raw or "").strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def _is_unsafe_path(norm: str) -> bool:
    if not norm:
        return True
    if norm.startswith("/") or (len(norm) >= 2 and norm[1] == ":"):
        return True
    parts = [p for p in norm.split("/") if p]
    return any(p in {"..", "."} for p in parts)


def load_policy(policy_path: Path = DEFAULT_POLICY_PATH) -> dict:
    data = json.loads(policy_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("default_decision") != "deny":
        raise ValueError("Invalid publish policy: default_decision must be deny")
    if not isinstance(data.get("scopes"), dict):
        raise ValueError("Invalid publish policy: missing scopes")
    return data


def _is_forbidden(norm: str, policy: dict) -> bool:
    folded = norm.casefold()
    for exact in policy.get("forbidden_exact", ()):
        if folded == str(exact).casefold():
            return True
    for prefix in policy.get("forbidden_prefixes", ()):
        p = str(prefix).casefold()
        if folded.startswith(p) or folded == p.rstrip("/"):
            return True
    name = Path(folded).name
    forbidden_names = {str(x).casefold() for x in policy.get("forbidden_filenames", ())}
    if name in forbidden_names:
        return True
    return False


def authorize_publish(
    paths: list[str],
    scope: str,
    *,
    explicit_approval: bool = False,
    repo_root: Path = ROOT,
    policy: dict | None = None,
) -> dict:
    """Evaluate a publish request under least-privilege, deny-by-default rules.

    Never echoes private paths or file contents in the returned summary.
    """
    try:
        active_policy = load_policy() if policy is None else policy
    except (OSError, ValueError, json.JSONDecodeError):
        return {
            "allowed": False,
            "decision": "deny",
            "reason": "policy_unavailable",
            "scope": str(scope),
            "checked_count": 0,
        }

    scope_cfg = active_policy.get("scopes", {}).get(scope)
    if not isinstance(scope_cfg, dict) or not scope_cfg.get("allow_publish", False):
        return {
            "allowed": False,
            "decision": "deny",
            "reason": "scope_not_authorized",
            "scope": str(scope),
            "checked_count": 0,
        }

    if scope_cfg.get("requires_explicit_approval", True) and not explicit_approval:
        return {
            "allowed": False,
            "decision": "deny",
            "reason": "explicit_approval_required",
            "scope": str(scope),
            "checked_count": 0,
        }

    if not paths:
        return {
            "allowed": False,
            "decision": "deny",
            "reason": "empty_publish_set",
            "scope": str(scope),
            "checked_count": 0,
        }

    allowed_paths = {
        _normalize_rel_path(p) for p in scope_cfg.get("allowed_paths", ()) if str(p).strip()
    }
    normalized_paths: list[str] = []
    for raw in paths:
        norm = _normalize_rel_path(raw)
        if _is_unsafe_path(norm):
            return {
                "allowed": False,
                "decision": "deny",
                "reason": "unsafe_path",
                "scope": str(scope),
                "checked_count": len(normalized_paths),
            }
        if _is_forbidden(norm, active_policy):
            return {
                "allowed": False,
                "decision": "deny",
                "reason": "forbidden_private_path",
                "scope": str(scope),
                "checked_count": len(normalized_paths),
            }
        if norm not in allowed_paths:
            return {
                "allowed": False,
                "decision": "deny",
                "reason": "path_outside_scope",
                "scope": str(scope),
                "checked_count": len(normalized_paths),
            }
        normalized_paths.append(norm)

    if scope_cfg.get("require_approved_blob_sha", False):
        try:
            entries = index_entries(repo_root)
            if violations(entries) != 0:
                return {
                    "allowed": False,
                    "decision": "deny",
                    "reason": "privacy_gate_failed",
                    "scope": str(scope),
                    "checked_count": len(normalized_paths),
                }
            entry_map = {path: (sha, mode, stage) for path, sha, mode, stage in entries}
            for norm in normalized_paths:
                if norm not in APPROVED:
                    return {
                        "allowed": False,
                        "decision": "deny",
                        "reason": "unapproved_snapshot_path",
                        "scope": str(scope),
                        "checked_count": len(normalized_paths),
                    }
                meta = entry_map.get(norm)
                if not meta or meta != (APPROVED[norm], "100644", "0"):
                    return {
                        "allowed": False,
                        "decision": "deny",
                        "reason": "unapproved_snapshot_content",
                        "scope": str(scope),
                        "checked_count": len(normalized_paths),
                    }
        except (OSError, ValueError, subprocess.SubprocessError):
            return {
                "allowed": False,
                "decision": "deny",
                "reason": "index_verification_failed",
                "scope": str(scope),
                "checked_count": len(normalized_paths),
            }

    return {
        "allowed": True,
        "decision": "allow",
        "reason": "authorized",
        "scope": str(scope),
        "checked_count": len(normalized_paths),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate publish authorization under least privilege.")
    parser.add_argument("--scope", required=True, help="Publish scope name from privacy_publish_policy.json")
    parser.add_argument("--path", action="append", dest="paths", default=[], help="Relative path to publish")
    parser.add_argument("--explicit-approval", action="store_true", help="Explicit human publish authorization")
    parser.add_argument("--repo", default=str(ROOT), help="Path to Git repository root")
    parser.add_argument("--policy", default=str(DEFAULT_POLICY_PATH), help="Path to publish policy JSON")
    args = parser.parse_args(argv)

    try:
        policy = load_policy(Path(args.policy).resolve())
    except (OSError, ValueError, json.JSONDecodeError):
        print(json.dumps({"allowed": False, "decision": "deny", "reason": "policy_unavailable"}))
        return 1

    result = authorize_publish(
        args.paths,
        args.scope,
        explicit_approval=args.explicit_approval,
        repo_root=Path(args.repo).resolve(),
        policy=policy,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["allowed"] else 1


if __name__ == "__main__":
    sys.exit(main())
