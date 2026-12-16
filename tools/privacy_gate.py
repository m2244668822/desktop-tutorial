"""Reject tracked private sync output and modifications to approved public snapshots."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PREFIX = "config/agent_profiles/"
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

def main():
    try:
        raw = subprocess.check_output(["git", "ls-files", "--stage", "-z"], cwd=ROOT)
        entries = []
        for item in raw.split(b"\x00"):
            if item:
                meta, path = item.split(b"\t", 1)
                mode, sha, stage = meta.decode("ascii").split()
                entries.append((path.decode("utf-8", "surrogateescape"), sha, mode, stage))
        count = violations(entries)
    except (OSError, ValueError, subprocess.SubprocessError):
        print("Privacy gate: unable to verify index")
        return 1
    print(f"Privacy gate: {count} violations; content and paths withheld")
    return int(count != 0)

if __name__ == "__main__":
    sys.exit(main())
