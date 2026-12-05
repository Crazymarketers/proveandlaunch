# SPDX-License-Identifier: AGPL-3.0-only
import json
import os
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
    assert body["engine"] == "mirofish"
    assert body["upstream_commit"] == contract.pinned_commit() == "7657031ac01184afe2cb220f5ee3545573b5e843"
    assert body["source_url"].endswith("/engines/mirofish")


MEMORY = bool(os.environ.get("MIROFISH_MEMORY") == "graphiti" and os.environ.get("NEO4J_URI"))


@pytest.mark.skipif(MEMORY, reason="memory is configured here")
def test_degraded_without_memory(c):
    body = c.get("/health").json()
    assert body["status"] == "degraded" and body["issues"] == ["memory_not_configured"]


@pytest.mark.skipif(MEMORY, reason="memory is configured here")
def test_graph_absent_without_memory(c):
    r = c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "graph", "inputs": {"seed_text": "s",
               "goal": "g"}}, headers=contract.headers())
    assert r.status_code == 422


def test_simulate_not_offered(c):
    r = c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "simulate", "inputs": {}},
               headers=contract.headers())
    assert r.status_code == 422


@pytest.mark.skipif(not MEMORY, reason="needs MIROFISH_MEMORY=graphiti and a Neo4j")
def test_graph_run_uses_our_memory_and_cleans_up(c):
    assert c.get("/health").json()["issues"] == []
    body = contract.run(c, "graph", {"seed_text": "Acme Tea supplies tea to Office Co every week.",
                                     "goal": "Who would buy?"})
    assert body["status"] == "succeeded", body
    g = body["result"]["graph"]
    assert g["chunks"] == 1 and g["node_count"] >= 0
    assert body["usage"]["llm_calls"] >= 2
    assert "Traceback" not in json.dumps(body)


def test_scenario_input_limits(c):
    def post(inputs):
        return c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "ontology", "inputs": inputs},
                      headers=contract.headers()).status_code
    assert post({"seed_text": "x" * 20001, "goal": "g"}) == 422
    assert post({"seed_text": "s", "goal": "g" * 501}) == 422


def test_mock_run_completes_or_fails_cleanly(c):
    body = contract.run(c, "ontology", {"seed_text": "Acme sells tea to offices.", "goal": "Who would buy?"})
    assert body["status"] in {"succeeded", "failed"}, body
    assert body["usage"]["llm_calls"] >= 1
    text = json.dumps(body)
    assert "Traceback" not in text and "File \"" not in text


def test_run_responses_carry_source_url(c):
    body = contract.run(c, "ontology", {"seed_text": "s", "goal": "g"})
    assert body["source_url"].endswith("/engines/mirofish")
