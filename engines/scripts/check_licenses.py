# SPDX-License-Identifier: Apache-2.0
"""Check that each pinned research engine still carries the license confirmed on 2026-12-04.

Usage: python -I engines/scripts/check_licenses.py [engines_dir]   (exit 0 = all good)
"""
from __future__ import annotations

import sys
from pathlib import Path

# engine folder -> (license file inside upstream/, phrases that must all appear)
EXPECTED: dict[str, tuple[str, list[str]]] = {
    "tinytroupe": ("LICENSE", ["MIT License", "Copyright (c) Microsoft Corporation"]),
    "concordia": ("LICENSE", ["Apache License", "Version 2.0, January 2004"]),
    "mirofish": ("LICENSE", ["GNU AFFERO GENERAL PUBLIC LICENSE", "Version 3, 19 November 2007"]),
    "agentsociety": ("LICENSE", ["Apache License", "Version 2.0, January 2004"]),
}


def read_pinned(path: Path) -> dict[str, str]:
    """Reads a PINNED file (key=value lines) into a dict."""
    pairs = (line.split("=", 1) for line in path.read_text().splitlines() if "=" in line)
    return {k.strip(): v.strip() for k, v in pairs}


def license_problems(engines_dir: Path) -> list[str]:
    """Checks each pinned upstream's licence file against the licence we expect; returns the problems found (empty when all match)."""
    problems: list[str] = []
    for engine, (name, phrases) in EXPECTED.items():
        lic = engines_dir / engine / "upstream" / name
        if not lic.is_file():
            problems.append(f"{engine}: {name} missing")
            continue
        text = " ".join(lic.read_text(errors="replace").split())
        problems += [f"{engine}: '{p}' not found in {name}" for p in phrases if p not in text]
    for p in engines_dir.rglob("commercial"):
        if "agentsociety" in p.parts:
            problems.append(f"agentsociety commercial folder present: {p}")
    return problems


def main(argv: list[str] | None = None) -> int:
    """Command-line entry: exits non-zero when any engine's upstream licence doesn't match."""
    argv = sys.argv[1:] if argv is None else argv
    engines_dir = Path(argv[0]) if argv else Path(__file__).resolve().parents[1]
    problems = license_problems(engines_dir)
    for line in problems:
        print(line)
    print("licenses ok" if not problems else f"{len(problems)} license problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
