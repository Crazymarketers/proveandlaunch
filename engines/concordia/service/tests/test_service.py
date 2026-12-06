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
    assert body["engine"] == "concordia" and body["status"] == "ok"
    assert body["upstream_commit"] == contract.pinned_commit() == "702998f57da71f87bf4e607abc1325ee51cca21f"


def test_scenario_input_limits(c):
    def post(inputs):
        return c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "buyer_conversation", "inputs": inputs},
                      headers=contract.headers()).status_code
    assert post({"product": "x" * 4001, "buyer_profile": "b"}) == 422
    assert post({"product": "p", "buyer_profile": "b", "turns": 7}) == 422
    assert post({"product": "p"}) == 422


def test_mock_run_completes_or_fails_cleanly(c):
    body = contract.run(c, "buyer_conversation", {"product": "A tea subscription", "buyer_profile": "Busy parent",
                                                  "turns": 2})
    assert body["status"] in {"succeeded", "failed"}, body
    assert body["usage"]["llm_calls"] >= 1
    text = json.dumps(body)
    assert "Traceback" not in text and "File \"" not in text


def test_hashed_embedder_is_deterministic_and_normalised():
    import runner
    a, b = runner.hashed_embedder("hello world"), runner.hashed_embedder("hello world")
    assert (a == b).all() and abs(float((a ** 2).sum()) - 1.0) < 1e-9 and a.shape == (256,)


def test_the_idea_test_scenario_is_offered(c):
    """The product scenario must be registered, not only the original demo one (found on the first real-model run)."""
    r = c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "idea_test", "inputs": {}}, headers=contract.headers())
    assert r.status_code == 422 and "unknown_scenario" not in r.text  # known scenario, bad inputs


def test_the_idea_test_live_model_is_importable_from_the_pinned_upstream():
    """Built offline: only checks the import path and constructor match the pinned Concordia."""
    from types import SimpleNamespace

    from scenarios.idea_test import _gpt
    model = _gpt(SimpleNamespace(llm_model="m", llm_api_key="k", llm_base_url="http://127.0.0.1:9/v1"))
    assert hasattr(model, "sample_text")
