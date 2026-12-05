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
