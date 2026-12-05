# SPDX-License-Identifier: Apache-2.0
import json
from pathlib import Path

import pytest

from engine_service import contract

SERVICE = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def c():
    client = contract.client(SERVICE)
    yield client
    client.__exit__(None, None, None)


def test_health_reports_pinned_commit(c):
    body = c.get("/health").json()
    assert body["engine"] == "agentsociety" and body["status"] == "ok"
    assert body["upstream_commit"] == contract.pinned_commit() == "e7186aad430e4c392b6d1c252120bffea8d9c900"


def test_scenario_input_limits(c):
    def post(inputs):
        return c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "public_goods", "inputs": inputs},
                      headers=contract.headers()).status_code
    assert post({"agents": 9}) == 422
    assert post({"rounds": 6}) == 422
    assert post({"framing": "x" * 2001}) == 422


def test_mock_run_completes_or_fails_cleanly(c):
    body = contract.run(c, "public_goods", {"agents": 2, "rounds": 1})
    assert body["status"] in {"succeeded", "failed"}, body
    assert body["usage"]["llm_calls"] >= 1
    text = json.dumps(body)
    assert "Traceback" not in text and "File \"" not in text


def test_commercial_package_not_installed():
    import importlib.util
    assert importlib.util.find_spec("agentsociety") is None
