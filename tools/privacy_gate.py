"""Reject tracked private sync output and modifications to approved public snapshots."""
import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PREFIX = "config/agent_profiles/"
ZERO_SHA = "0" * 40
APPROVED = {
    PREFIX + "synced_chatgpt_custom_instructions.md": "a1970b97a1dca7f7efd306e800aeb18c28665449",
    PREFIX + "synced_chatgpt_custom_instructions.json": "6e1847befae8ded50a3c64fec4555847260b8fe4",
}


def violations(entries):
    count = 0
    seen = set()
    for path, sha, mode, stage in entries:
        normalized = path.casefold()
        if normalized.startswith((PREFIX + ".local/").casefold()) or normalized == (PREFIX + ".local").casefold():
            count += 1
        elif Path(normalized).name in {Path(p).name for p in APPROVED}:
            if path not in APPROVED or sha != APPROVED[path] or mode != "100644" or stage != "0":
                count += 1
            seen.add(path)
    return count + len(set(APPROVED) - seen)


def index_entries(repo_root: Path = ROOT):
    raw = subprocess.check_output(["git", "ls-files", "--stage", "-z"], cwd=repo_root)
    entries = []
    for item in raw.split(b"\x00"):
        if item:
            meta, path = item.split(b"\t", 1)
            mode, sha, stage = meta.decode("ascii").split()
            entries.append((path.decode("utf-8", "surrogateescape"), sha, mode, stage))
    return entries


def commit_tree_entries(commit_sha: str, repo_root: Path = ROOT):
    raw = subprocess.check_output(["git", "ls-tree", "-r", "-z", commit_sha], cwd=repo_root)
    entries = []
    for item in raw.split(b"\x00"):
        if item:
            meta, path = item.split(b"\t", 1)
            mode, _obj_type, sha = meta.decode("ascii").split()
            entries.append((path.decode("utf-8", "surrogateescape"), sha, mode, "0"))
    return entries


def list_commits(rev_args: list[str], repo_root: Path = ROOT) -> list[str]:
    if not rev_args:
        return []
    raw = subprocess.check_output(["git", "rev-list", *rev_args], cwd=repo_root)
    return [line.decode("ascii").strip() for line in raw.splitlines() if line.strip()]


def check_commits(commits: list[str], repo_root: Path = ROOT) -> tuple[int, int]:
    unique_commits = list(dict.fromkeys(commits))
    total = 0
    for commit_sha in unique_commits:
        total += violations(commit_tree_entries(commit_sha, repo_root))
    return total, len(unique_commits)


def parse_pre_push_updates(lines) -> list[tuple[str, str, str, str]]:
    updates = []
    for raw_line in lines:
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) != 4:
            raise ValueError("Malformed pre-push ref update line")
        local_ref, local_sha, remote_ref, remote_sha = parts
        for sha in (local_sha, remote_sha):
            if len(sha) != 40 or any(c not in "0123456789abcdefABCDEF" for c in sha):
                raise ValueError("Invalid SHA in pre-push ref update")
        updates.append((local_ref, local_sha, remote_ref, remote_sha))
    return updates


def check_pre_push_lines(lines, repo_root: Path = ROOT) -> tuple[int, int]:
    updates = parse_pre_push_updates(lines)
    commits: list[str] = []
    for _local_ref, local_sha, _remote_ref, remote_sha in updates:
        if local_sha == ZERO_SHA:
            continue
        if remote_sha == ZERO_SHA:
            rev_args = [local_sha, "--not", "--remotes"]
        else:
            rev_args = [f"{remote_sha}..{local_sha}"]
        commits.extend(list_commits(rev_args, repo_root))
    return check_commits(commits, repo_root)


def main(argv=None, stdin=None):
    parser = argparse.ArgumentParser(description="Verify Git index or commit history against privacy rules.")
    parser.add_argument("--repo", default=str(ROOT), help="Path to Git repository root")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--commits", help="Revision range to inspect (for example: base..head)")
    group.add_argument("--pre-push", action="store_true", help="Read Git pre-push ref updates from stdin")
    args = parser.parse_args(argv)
    repo_root = Path(args.repo).resolve()

    try:
        if args.pre_push:
            stream = sys.stdin if stdin is None else stdin
            count, commit_count = check_pre_push_lines(stream, repo_root)
            print(
                f"Privacy gate (history): {count} violations across {commit_count} commits; "
                "content and paths withheld"
            )
            return int(count != 0)
        if args.commits:
            commits = list_commits([args.commits], repo_root)
            count, commit_count = check_commits(commits, repo_root)
            print(
                f"Privacy gate (history): {count} violations across {commit_count} commits; "
                "content and paths withheld"
            )
            return int(count != 0)
        count = violations(index_entries(repo_root))
    except (OSError, ValueError, subprocess.SubprocessError):
        mode_label = "history" if (args.pre_push or args.commits) else "index"
        print(f"Privacy gate: unable to verify {mode_label}")
        return 1
    print(f"Privacy gate: {count} violations; content and paths withheld")
    return int(count != 0)


if __name__ == "__main__":
    sys.exit(main())
