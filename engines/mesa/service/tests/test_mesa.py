# SPDX-License-Identifier: Apache-2.0
"""Mesa engine: the agent-based model on its own (real, deterministic), the Market protocol on Mesa with a scripted
model, and the service contract in mock mode."""
import json
import os
import sys
from pathlib import Path

import pytest

SERVICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE))
REPO = Path(__file__).resolve().parents[4] if len(Path(__file__).resolve().parents) > 4 else Path("/nonexistent")
FIXTURE = REPO / "products/prove/tests/research/fixtures/market_entry-mesa-answer.json"

from engine_service.research.market import MarketHooks, MarketPlan, run_market  # noqa: E402
from engine_service.research.testing import ScriptedChat, market_plan  # noqa: E402
from engine_service.testing import fake_context  # noqa: E402
from scenarios.adoption_model import Assumptions, sensitivity, simulate  # noqa: E402


def test_same_inputs_same_curve_and_it_only_goes_up():
    a = simulate([0.1, 0.3, 0.6], 8, Assumptions(), seed=5)
    assert a == simulate([0.1, 0.3, 0.6], 8, Assumptions(), seed=5)
    assert len(a) == 9 and a[0] == 0 and all(x <= y for x, y in zip(a, a[1:]))


def test_reach_caps_adoption_and_more_intent_means_more_uptake():
    assert simulate([0.9], 12, Assumptions(reach=0.25), seed=2)[-1] <= 25.0
    assert simulate([0.05], 8, Assumptions(), seed=3)[-1] < simulate([0.6], 8, Assumptions(), seed=3)[-1]


def test_sensitivity_moves_one_assumption_at_a_time():
    s = sensitivity([0.3], 4, Assumptions(), seed=1)
    assert set(s) == {"base", "intent_discount", "imitation_per_year", "reach"}
    lo, hi = s["intent_discount"].values()
    assert lo <= s["base"] <= hi


def test_market_protocol_on_mesa():
    import runner
    ctx = fake_context()
    try:
        plan = MarketPlan.model_validate(market_plan(per_market=4))
        a = run_market(plan, ctx, ScriptedChat(), MarketHooks(adoption=runner.mesa_adoption, engine_label="mesa"))
    finally:
        ctx.close()
    m = a["research"]["market"]
    assert [x["rank"] for x in m["markets"]] == [1, 2, 3]
    ke = next(x for x in m["markets"] if x["countryCode"] == "KE")
    gh = next(x for x in m["markets"] if x["countryCode"] == "GH")
    assert ke["reasons"][0] == {"text": "Internet users: 40 % of population (2023).", "basis": "figure", "evidenceId": "E1"}
    assert ke["dimensions"]["techReadiness"] == {"score": 40.0, "basis": "figure"}
    assert gh["figures"] == [] and all(r["basis"] != "figure" for r in gh["reasons"])
    assert all(p["percent"] <= 40.0 for p in ke["adoption"])  # reach = internet users
    assert a["diagnostics"]["assumptions"]["Kenya"]["reach"] == 0.4
    assert a["meta"]["model_type"] == "market" and a["meta"]["persona_count"] == 12
    # reproducible: the quantitative part doesn't depend on chance between reruns
    ctx2 = fake_context()
    try:
        b = run_market(MarketPlan.model_validate(market_plan(per_market=4)), ctx2, ScriptedChat(), MarketHooks(adoption=runner.mesa_adoption))
    finally:
        ctx2.close()
    assert [x["adoption"] for x in b["research"]["market"]["markets"]] == [x["adoption"] for x in m["markets"]]
    json.dumps(a, allow_nan=False)
    if os.environ.get("UPDATE_FIXTURE"):
        FIXTURE.write_text(json.dumps(a, indent=1) + "\n")


@pytest.fixture(scope="module")
def c():
    from engine_service import contract
    client = contract.client(SERVICE, {"ENGINE_PINNED_FILE": str(SERVICE.parent / "PINNED")})
    yield client
    client.__exit__(None, None, None)


def test_health_and_a_real_deterministic_run_through_the_service(c):
    from engine_service import contract
    h = c.get("/health").json()
    assert h["engine"] == "mesa" and h["status"] == "ok" and h["upstream_commit"].startswith("e5c316ca")
    body = contract.run(c, "adoption", {"stated": [0.2, 0.4], "quarters": 4, "seed": 9})
    assert body["status"] == "succeeded", body
    assert len(body["result"]["adoption"]) == 5
    again = contract.run(c, "adoption", {"stated": [0.2, 0.4], "quarters": 4, "seed": 9})
    assert again["result"]["adoption"] == body["result"]["adoption"]


def test_market_entry_in_mock_mode_fails_cleanly(c):
    from engine_service import contract
    body = contract.run(c, "market_entry", market_plan(per_market=2))
    assert body["status"] == "failed"  # the mock model's answers are unusable, and nothing is invented
    assert "Traceback" not in json.dumps(body)


def test_bad_inputs_are_refused(c):
    from engine_service import contract
    r = c.post("/runs", json={"tenant_id": contract.TENANT, "scenario": "adoption", "inputs": {"stated": []}}, headers=contract.headers())
    assert r.status_code == 422
