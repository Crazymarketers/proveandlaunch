# SPDX-License-Identifier: AGPL-3.0-only
"""The Reaction model on the MiroFish engine: the engine's own graph stage, then the shared Reaction protocol.
A scripted model answers through the run's gateway, so nothing is spent and no network is used."""
import json
import os
from pathlib import Path

import pytest

from engine_service.research.reaction import ReactionPlan
from engine_service.research.testing import ScriptedChat, reaction_plan, scripted_llm
from engine_service.testing import fake_context

MEMORY = bool(os.environ.get("MIROFISH_MEMORY") == "graphiti" and os.environ.get("NEO4J_URI"))


@pytest.fixture
def ctx():
    c = fake_context(llm=scripted_llm(ScriptedChat()))
    yield c
    c.close()


def test_reaction_runs_the_engine_graph_stage_then_the_protocol(ctx):
    import runner
    a = runner.reaction(ReactionPlan.model_validate(reaction_plan()), ctx)
    assert a["diagnostics"]["engine"] == "mirofish"
    assert a["diagnostics"]["graph"]["mode"] == ("knowledge_graph" if MEMORY else "ontology_only")
    assert [s["stage"] for s in a["transcript"]["stages"]][0] == "individual_evaluation"
    assert a["meta"]["model_type"] == "reaction" and len(a["research"]["reaction"]["timeline"]) == a["meta"]["rounds"] + 1
    json.dumps(a, allow_nan=False)


def test_reaction_is_offered_and_checks_its_inputs():
    import runner
    assert "reaction" in runner.SCENARIOS
    bad = reaction_plan()
    bad["inputs"]["stakeholders"] = []
    with pytest.raises(Exception):
        ReactionPlan.model_validate(bad).reaction()
