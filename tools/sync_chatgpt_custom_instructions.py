#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Sync the latest ChatGPT custom instructions into the desktop agent system."""

from __future__ import annotations

import argparse
import json
import re
import os
import subprocess
import tempfile
from datetime import datetime
from pathlib import Path


BASE_DIR = Path(__file__).resolve().parent.parent
PRIVATE_DIR = Path('config/agent_profiles/.local')
DEFAULT_SOURCE_CANDIDATES = (
    "500/llama32-chat/openai_format_analysis.json",
    "500/llama32-chat/data/local_knowledge/complete_chatgpt_database.json",
)


def decode_json_string_value(raw: str) -> str:
    try:
        return json.loads(f'"{raw}"')
    except Exception:
        return raw.replace("\\n", "\n").replace("\\t", "\t").strip()


def extract_custom_instructions(path: Path) -> dict[str, str] | None:
    if not path.exists() or not path.is_file():
        return None
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        return None

    model_matches = [
        decode_json_string_value(match).strip()
        for match in re.findall(
            r'"about_model_message"\s*:\s*"((?:\\.|[^"\\])*)"', text
        )
    ]
    user_matches = [
        decode_json_string_value(match).strip()
        for match in re.findall(r'"about_user_message"\s*:\s*"((?:\\.|[^"\\])*)"', text)
    ]

    about_model = next((item for item in reversed(model_matches) if item), "")
    about_user = next((item for item in reversed(user_matches) if item), "")

    if not about_model and not about_user:
        return None
    if about_user.startswith("Other Information:"):
        about_user = about_user.replace("Other Information:", "", 1).strip()

    return {
        "source_path": str(path.resolve()),
        "about_model_message": about_model,
        "about_user_message": about_user,
    }


def choose_source(workspace: Path, explicit_source: str | None) -> dict[str, str]:
    candidates: list[Path] = []
    if explicit_source:
        candidates.append(Path(explicit_source).expanduser().resolve())
    else:
        for rel_path in DEFAULT_SOURCE_CANDIDATES:
            candidates.append((workspace / rel_path).resolve())
            if workspace != BASE_DIR:
                candidates.append((BASE_DIR / rel_path).resolve())

    seen = set()
    ranked: list[tuple[float, dict[str, str]]] = []
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        extracted = extract_custom_instructions(candidate)
        if not extracted:
            continue
        mtime = candidate.stat().st_mtime
        ranked.append((mtime, extracted))

    if not ranked:
        raise FileNotFoundError('No usable custom instructions source found')

    ranked.sort(key=lambda item: item[0], reverse=True)
    return ranked[0][1]


def render_markdown(payload: dict[str, str]) -> str:
    lines = [
        "# Synced ChatGPT Custom Instructions",
        "",
        "這份檔案由 `tools/sync_chatgpt_custom_instructions.py` 自動產生。",
        "桌面智能體會優先讀取這份同步檔，而不是掃描大型匯出資料。",
        "",
        f"- synced_at: {datetime.now().isoformat()}",
        f"- source_path: `{payload['source_path']}`",
        "",
        "## 關於使用者",
        "",
        payload.get("about_user_message", "").strip() or "（未提供）",
        "",
        "## 希望助理如何回應",
        "",
        payload.get("about_model_message", "").strip() or "（未提供）",
        "",
        "## 套用規則",
        "",
        "- 這是全智能體共用層。",
        "- 不覆蓋各角色自己的專業定位。",
        "- 若角色 prompt 與此檔衝突，以安全限制與角色職責優先。",
        "",
    ]
    return "\n".join(lines)


def _restrict_private_dir_permissions(profile_dir: Path) -> None:
    if os.name == "posix":
        profile_dir.chmod(0o700)
        return
    if os.name == "nt":
        user = os.environ.get("USERNAME", "").strip()
        domain = os.environ.get("USERDOMAIN", "").strip()
        principal = f"{domain}\\{user}" if domain and user else user
        if not principal:
            return
        subprocess.run(
            ["icacls", str(profile_dir), "/inheritance:r", "/grant:r", f"{principal}:(OI)(CI)F"],
            check=False,
            capture_output=True,
        )


def write_outputs(payload: dict[str, str], workspace: Path = BASE_DIR) -> None:
    profile_dir = workspace / PRIVATE_DIR
    for parent in (profile_dir, *profile_dir.parents):
        if parent.is_symlink():
            raise RuntimeError('Unsafe private output path')
    tracked = subprocess.run(['git', 'ls-files', '-z', '--', str(PRIVATE_DIR)], cwd=workspace, check=True, capture_output=True)
    if tracked.stdout:
        raise RuntimeError('Private output directory contains tracked files')
    profile_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    _restrict_private_dir_permissions(profile_dir)
    def private_write(name: str, content: str) -> None:
        target = profile_dir / name
        if target.is_symlink():
            raise RuntimeError('Unsafe private output target')
        fd, temporary = tempfile.mkstemp(dir=profile_dir)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                stream.write(content)
            os.replace(temporary, target)
        finally:
            Path(temporary).unlink(missing_ok=True)
    metadata = {
        "synced_at": datetime.now().isoformat(),
        "source_path": payload["source_path"],
        "about_user_message": payload.get("about_user_message", ""),
        "about_model_message": payload.get("about_model_message", ""),
    }
    private_write('synced_chatgpt_custom_instructions.json', json.dumps(metadata, ensure_ascii=False, indent=2) + '\n')
    private_write('synced_chatgpt_custom_instructions.md', render_markdown(payload))


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Sync ChatGPT custom instructions into the agent system."
    )
    parser.add_argument("--workspace", type=str, default=".", help="Workspace root.")
    parser.add_argument(
        "--source", type=str, default="", help="Explicit export file path."
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="Preview only, do not write files."
    )
    args = parser.parse_args()

    workspace = Path(args.workspace).expanduser().resolve()
    try:
        payload = choose_source(workspace, args.source or None)
    except (OSError, ValueError):
        print("Private sync source unavailable.")
        return 1

    print("== ChatGPT Custom Instructions Sync ==")
    print(f"about_user_message: {'yes' if payload.get('about_user_message') else 'no'}")
    print(
        f"about_model_message: {'yes' if payload.get('about_model_message') else 'no'}"
    )

    if args.dry_run:
        print("\n[Preview]")
        print("Private content withheld; no files written.")
        return 0

    try:
        write_outputs(payload, workspace)
    except (OSError, RuntimeError, subprocess.SubprocessError):
        print("Private sync blocked; check local configuration.")
        return 1
    print('Private sync completed.')
    print("桌面智能體下次建立 prompt 時，會優先讀這份同步檔。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
