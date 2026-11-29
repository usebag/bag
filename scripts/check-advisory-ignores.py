"""Fail when an advisory that deny.toml ignores could reach a build, or when the ignore has outlived its date.

    .venv/bin/python -I scripts/check-advisory-ignores.py                  # deny.toml and the build inputs here
    .venv/bin/python -I scripts/check-advisory-ignores.py --today 2026-12-07
    .venv/bin/python -I scripts/check-advisory-ignores.py --self-test      # the pure functions on synthetic data

An advisory goes in deny.toml's `ignore` only when it cannot reach anything we build, and only until a fixed version
can be taken. This check holds each such ignore to both. For every advisory it knows (PREMISES below), while
deny.toml ignores it:
* the ignore's reason names its removal date as `remove by YYYY-MM-DD`; from the day after that date (UTC) the ignore
  is stale and the check fails, so the ignore is removed and the fixed version taken;
* nothing in the tree enables what the advisory needs: every text file git lists in the tree (tracked, or untracked
  and not ignored) is read for the advisory's patterns, ignoring case, except markdown, the lock files, deny.toml and
  this script; a file with a NUL byte is binary and skipped. Any line that matches fails the check, so a switch added
  anywhere (a .cargo/config, a workflow, a Dockerfile or compose file, a script, package.json, a TypeScript build step)
  is caught. Run outside a git work tree, the check cannot list the files and fails.
An ignore of an advisory this file does not know fails too: each ignore needs its premise written here.
When deny.toml ignores none of them, the check passes and reads nothing else. Stdlib only; run it with -I.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path

REMOVE_BY = re.compile(r"\bremove by (\d{4}-\d{2}-\d{2})\b")


@dataclass(frozen=True)
class Premise:
    what: str  # what the ignore assumes, in words
    patterns: tuple[str, ...]  # a line of a build input that matches any of these breaks the premise


PREMISES: dict[str, Premise] = {
    # curve25519-dalek before 5.1.0: a scalar multiplication fault in the AVX-512 backend. The crate's build script
    # compiles that backend only when the target's features include avx512ifma and avx512vl at build time, or when
    # the curve25519_dalek_backend cfg asks for it; with neither, an x86_64 build takes the AVX2 backend.
    "RUSTSEC-2026-0620": Premise(
        "no build compiles curve25519-dalek's AVX-512 backend",
        (
            r"avx512",
            r"avx-512",
            r"curve25519_dalek_backend",
            r"target-cpu",
            r"target_cpu",
            r"target-feature",
            r"target_feature",
        ),
    ),
}


def ignores(deny_text: str) -> list[tuple[str, str]]:
    """(id, reason) for each entry of [advisories] ignore; a bare id string has the reason ''."""
    out = []
    for entry in tomllib.loads(deny_text).get("advisories", {}).get("ignore", []):
        if isinstance(entry, str):
            out.append((entry, ""))
        else:
            out.append((str(entry.get("id", "")), str(entry.get("reason", ""))))
    return out


SELF = "scripts/check-advisory-ignores.py"
LOCKS = ("Cargo.lock", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml")


def is_build_input(path: str) -> bool:
    """Every file but markdown, the lock files, deny.toml and this script: any of them could set a build's flags."""
    p = Path(path)
    return not (p.suffix.lower() == ".md" or p.name in LOCKS or path in ("deny.toml", SELF))


def is_binary(data: bytes) -> bool:
    """A file with a NUL byte is binary; text files have none."""
    return b"\0" in data


def hits(path: str, text: str, patterns: tuple[str, ...]) -> list[str]:
    """`path:line: text` for each line of `text` that matches any of `patterns`, ignoring case."""
    rx = re.compile("|".join(patterns), re.IGNORECASE)
    return [f"{path}:{n}: {line.strip()}" for n, line in enumerate(text.splitlines(), start=1) if rx.search(line)]


def problems(deny_text: str, files: dict[str, str], today: date) -> list[str]:
    """Every problem with deny.toml's ignores, given the build inputs' texts by path and today's date (UTC)."""
    out = []
    for advisory, reason in ignores(deny_text):
        premise = PREMISES.get(advisory)
        if premise is None:
            out.append(f"{advisory}: ignored in deny.toml, but scripts/check-advisory-ignores.py has no premise for it")
            continue
        m = REMOVE_BY.search(reason)
        if m is None:
            out.append(f"{advisory}: the ignore's reason names no `remove by YYYY-MM-DD`")
        elif today > date.fromisoformat(m.group(1)):
            out.append(f"{advisory}: the ignore was to be removed by {m.group(1)}; take the fixed version instead")
        for path in sorted(files):
            if not is_build_input(path):
                continue
            for h in hits(path, files[path], premise.patterns):
                out.append(f"{advisory}: the ignore assumes {premise.what}, but {h}")
    return out


def tracked(root: Path) -> dict[str, str]:
    """The texts of the files git lists in `root` (tracked, or untracked and not ignored) that are read, binary
    files left out. Raises OSError when `root` is not a git work tree, so the check fails rather than passes."""
    listed = subprocess.run(
        ["git", "-C", str(root), "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        capture_output=True,
    )
    if listed.returncode != 0:
        raise OSError(f"git ls-files failed in {root}: {listed.stderr.decode().strip()}")
    out = {}
    for name in listed.stdout.decode().split("\0"):
        if name and is_build_input(name) and (root / name).is_file():
            data = (root / name).read_bytes()
            if not is_binary(data):
                out[name] = data.decode("utf-8", errors="replace")
    return out


def self_test() -> int:
    deny = 'ignore = [{ id = "RUSTSEC-2026-0620", reason = "AVX-512 only; remove by 2026-12-06" }]'
    deny = f"[advisories]\n{deny}\n"
    clean = {"deploy/relay/Dockerfile": "RUN cargo build --release --locked -p ac-relay\n"}
    day = date(2026, 11, 29)
    checks = [
        ("no ignore passes and reads nothing", problems("[advisories]\nignore = []\n", {"a.sh": "-C target-cpu=native"}, day) == []),
        ("the ignore with clean inputs passes", problems(deny, clean, day) == []),
        ("on its removal date it still passes", problems(deny, clean, date(2026, 12, 6)) == []),
        ("the day after its removal date it fails", len(problems(deny, clean, date(2026, 12, 7))) == 1),
        ("target-cpu=native in .cargo/config.toml fails", len(problems(deny, {".cargo/config.toml": '[build]\nrustflags = ["-C", "target-cpu=native"]\n'}, day)) == 1),
        ("RUSTFLAGS with target-feature in a workflow fails", len(problems(deny, {".github/workflows/ci.yml": "RUSTFLAGS: -C target-feature=+avx512ifma\n"}, day)) == 1),
        ("the cut's workflows are read", len(problems(deny, {"cut/workflows/relay-image.yml": "RUSTFLAGS: -Ctarget-cpu=x86-64-v4\n"}, day)) == 1),
        ("a backend cfg in a Dockerfile fails", len(problems(deny, {"deploy/x/Dockerfile": 'ENV RUSTFLAGS=--cfg curve25519_dalek_backend="avx512"\n'}, day)) == 1),
        ("a script that builds fails on target_cpu", len(problems(deny, {"scripts/b.sh": "export CARGO_TARGET_X_RUSTFLAGS=-Ctarget_cpu=native\n"}, day)) == 1),
        ("markdown, the locks, deny.toml and this script are not read", problems(deny, {"README.md": "avx512", "guide/x.md": "avx512", "Cargo.lock": "avx512", "package-lock.json": "avx512", "deny.toml": "avx512", SELF: "avx512"}, day) == []),
        ("a TypeScript build step fails", len(problems(deny, {"packages/e2e/test/global-setup.ts": "env: { RUSTFLAGS: '-C target-cpu=native' }\n"}, day)) == 1),
        ("a compose file fails", len(problems(deny, {"deploy/compose.yaml": "      RUSTFLAGS: -Ctarget-cpu=native\n"}, day)) == 1),
        ("package.json's scripts fail", len(problems(deny, {"package.json": '"build:relay": "RUSTFLAGS=-Ctarget-cpu=native cargo build"\n'}, day)) == 1),
        ("upper case matches", len(problems(deny, {"x.toml": "TARGET-CPU = 'NATIVE'\n"}, day)) == 1),
        ("a NUL byte marks a binary file", is_binary(b"PNG\0avx512") and not is_binary(b"avx512")),
        ("a reason with no date fails", len(problems('[advisories]\nignore = [{ id = "RUSTSEC-2026-0620", reason = "x" }]\n', clean, day)) == 1),
        ("an unknown advisory fails", len(problems('[advisories]\nignore = ["RUSTSEC-2000-0001"]\n', clean, day)) == 1),
    ]
    failed = [name for name, ok in checks if not ok]
    for name, ok in checks:
        print(f"check-advisory-ignores self-test: {'ok ' if ok else 'FAIL'} {name}")
    print(f"check-advisory-ignores self-test: {len(checks) - len(failed)} of {len(checks)} passed")
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--root", default=".", help="the repository's root (default: the current directory)")
    ap.add_argument("--today", help="the date to judge the removal dates against, YYYY-MM-DD (default: today, UTC)")
    ap.add_argument("--self-test", action="store_true", help="run the pure functions on synthetic data and exit")
    a = ap.parse_args(argv)
    if a.self_test:
        return self_test()
    root = Path(a.root)
    deny_text = (root / "deny.toml").read_text(encoding="utf-8")
    today = date.fromisoformat(a.today) if a.today else datetime.now(UTC).date()
    ignored = [advisory for advisory, _ in ignores(deny_text)]
    if not ignored:
        print("check-advisory-ignores: pass (deny.toml ignores no advisory)")
        return 0
    try:
        files = tracked(root)
    except OSError as e:
        print(f"check-advisory-ignores: RED (cannot list the files to read: {e})", file=sys.stderr)
        return 1
    found = problems(deny_text, files, today)
    for p in found:
        print(f"check-advisory-ignores: {p}", file=sys.stderr)
    if found:
        print(f"check-advisory-ignores: RED ({len(found)} problem(s), {len(ignored)} ignored advisory(ies))")
        return 1
    print(f"check-advisory-ignores: pass ({', '.join(ignored)} ignored; each premise holds and each date is ahead)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
