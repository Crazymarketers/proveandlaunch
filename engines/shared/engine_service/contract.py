# SPDX-License-Identifier: Apache-2.0
"""Checks every engine service's own tests run against it (same contract for all four)."""
from __future__ import annotations

import importlib
import os
import sys
import time
from pathlib import Path

TOKEN = "c" * 40
TENANT = "11111111-1111-4111-8111-111111111111"
FINAL = {"succeeded", "failed", "stopped", "cancelled"}


def client(service_dir: Path, extra_env: dict | None = None):
    """Build the service app in mock mode and return an entered TestClient."""
    from fastapi.testclient import TestClient

    os.environ.update({"ENGINE_SERVICE_TOKEN": TOKEN, "LLM_MODE": "mock", **(extra_env or {})})
    for k in [k for k in os.environ if k.startswith("ZEP_") and k not in (extra_env or {})]:
        del os.environ[k]
    sys.path.insert(0, str(service_dir))
    for mod in ("app", "runner"):
        sys.modules.pop(mod, None)
    app = importlib.import_module("app").app
    c = TestClient(app)
    c.__enter__()
    return c


def headers() -> dict:
    """Auth and business headers for contract tests."""
    return {"Authorization": f"Bearer {TOKEN}", "X-Tenant-Id": TENANT}


def run(c, scenario: str, inputs: dict, timeout: float = 240.0) -> dict:
    """Starts a run and waits for its result (contract tests)."""
    r = c.post("/runs", json={"tenant_id": TENANT, "scenario": scenario, "inputs": inputs,
                              "limits": {"max_tokens": 50000, "max_seconds": int(timeout)}}, headers=headers())
    assert r.status_code == 202, r.text
    rid = r.json()["run_id"]
    end = time.time() + timeout + 15
    while time.time() < end:
        body = c.get(f"/runs/{rid}", headers=headers()).json()
        if body["status"] in FINAL:
            return body
        time.sleep(0.25)
    raise AssertionError(f"run never finished: {body}")


def pinned_commit(path: Path = Path("/app/PINNED")) -> str:
    """The engine's pinned upstream commit, read from PINNED."""
    return next(line.split("=", 1)[1].strip() for line in path.read_text().splitlines() if line.startswith("commit="))
