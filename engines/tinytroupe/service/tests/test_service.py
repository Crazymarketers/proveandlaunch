# SPDX-License-Identifier: Apache-2.0
import json
from pathlib import Path

import pytest

from engine_service import contract

SERVICE = Path(__file__).resolve().parents[1]
PERSONAS = [{"name": "Ada", "age": 34, "occupation": "shop owner"}, {"name": "Bo", "description": "student"}]


@pytest.fixture(scope="module")
def c():
    client = contract.client(SERVICE)
    yield client
    client.__exit__(None, None, None)


def test_health_reports_pinned_commit(c):
    body = c.get("/health").json()
    assert body["engine"] == "tinytroupe" and body["status"] == "ok"
    assert body["upstream_commit"] == contract.pinned_commit() == "a6244b358a1fe1c71bf751f7ba0f8dfa368ec5a4"


def test_scenario_input_limits(c):
    def post(inputs):
        return c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "focus_group", "inputs": inputs},
                      headers=contract.headers()).status_code
    assert post({"pitch": "x" * 4001, "question": "q", "personas": PERSONAS}) == 422
    assert post({"pitch": "p", "question": "q", "personas": PERSONAS[:1]}) == 422
    assert post({"pitch": "p", "question": "q", "personas": PERSONAS * 3}) == 422


def test_mock_run_completes_or_fails_cleanly(c):
    body = contract.run(c, "focus_group", {"pitch": "A tea subscription", "question": "Would you buy it?",
                                           "personas": PERSONAS})
    assert body["status"] in {"succeeded", "failed"}, body
    assert body["usage"]["llm_calls"] >= 1
    text = json.dumps(body)
    assert "Traceback" not in text and "File \"" not in text


def test_the_ad_test_scenario_is_offered(c):
    """The product scenario must be registered, not only the original demo one (found on the first real-model run)."""
    r = c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "ad_test", "inputs": {}}, headers=contract.headers())
    assert r.status_code == 422 and "unknown_scenario" not in r.text  # known scenario, bad inputs
