# SPDX-License-Identifier: Apache-2.0
"""Tests for check_licenses.py: the pinned engines keep the licenses we confirmed on 2026-12-04."""
import subprocess
import sys
from pathlib import Path

ENGINES = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))

import check_licenses  # noqa: E402


def test_expected_licenses():
    assert check_licenses.license_problems(ENGINES) == []


def test_no_commercial_folder():
    hits = [p for p in ENGINES.rglob("*") if "commercial" in p.parts and "agentsociety" in str(p)]
    assert hits == []


def test_pinned_matches_checkout():
    for engine in ("tinytroupe", "concordia"):
        pinned = check_licenses.read_pinned(ENGINES / engine / "PINNED")
        head = subprocess.run(["git", "-C", str(ENGINES / engine / "upstream"), "rev-parse", "HEAD"],
                              capture_output=True, text=True, check=True).stdout.strip()
        assert head == pinned["commit"], engine


def test_every_engine_has_pinned_file():
    for engine in check_licenses.EXPECTED:
        pinned = check_licenses.read_pinned(ENGINES / engine / "PINNED")
        assert len(pinned["commit"]) == 40 and pinned["url"].startswith("https://github.com/")


def test_main_exit_code():
    assert check_licenses.main([str(ENGINES)]) == 0
