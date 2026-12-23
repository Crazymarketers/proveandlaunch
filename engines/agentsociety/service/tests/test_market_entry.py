# SPDX-License-Identifier: Apache-2.0
"""The Market model on AgentSociety 2, with a scripted model behind the run's gateway (no network, nothing spent)."""
import json
import os
import sys
from pathlib import Path

import pytest

SERVICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE))
_P = Path(__file__).resolve().parents
FIXTURE = (_P[4] if len(_P) > 4 else Path("/nonexistent")) / "products/prove/tests/research/fixtures/market_entry-agentsociety-answer.json"

from engine_service.research.market import MarketPlan  # noqa: E402
from engine_service.research.testing import ScriptedChat, market_plan, scripted_llm  # noqa: E402
from engine_service.testing import fake_context  # noqa: E402


@pytest.fixture
def ctx():
    c = fake_context(llm=scripted_llm(ScriptedChat()))
    yield c
    c.close()


def test_agents_decide_each_quarter_and_the_result_fits(ctx):
    import runner
    a = runner.market_entry(MarketPlan.model_validate(market_plan(per_market=3)), ctx)
    assert a["diagnostics"]["engine"] == "agentsociety"
    m = a["research"]["market"]["markets"]
    for x in m:
        pts = [p["percent"] for p in x["adoption"]]
        assert len(pts) == 5 and pts[0] == 0 and all(p <= q for p, q in zip(pts, pts[1:]))
        assert all(round(p * 3 / 100) * 100 / 3 == pytest.approx(p, abs=0.01) for p in pts)  # whole agents only
    assert a["diagnostics"]["assumptions"]["Kenya"]["world"].startswith("in-process")
    json.dumps(a, allow_nan=False)
    if os.environ.get("UPDATE_FIXTURE"):
        FIXTURE.write_text(json.dumps(a, indent=1) + "\n")


def test_the_world_never_runs_unknown_requests():
    import asyncio
    from engine_service.research.market import Panel, MarketRef
    from scenarios.market_entry import MarketWorld
    w = MarketWorld(Panel(name="Kenya", ref=MarketRef(name="Kenya", kind="country", countryCode="KE"), figures=None, personas=[]), "1 USD", "x", "")
    _, answer = asyncio.run(w.ask({}, "import os; os.system('id')"))
    assert answer == "unsupported request"
    _, answer = asyncio.run(w.ask({"variables": {"agent_name": "P01", "buy": True}}, "submit_decision", readonly=True))
    assert answer == "unsupported request"  # a read-only request can't change the world
