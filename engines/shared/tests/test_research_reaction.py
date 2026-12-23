# SPDX-License-Identifier: Apache-2.0
"""The shared Reaction protocol, driven by a scripted model (no network, nothing spent)."""
import json
import os
from pathlib import Path

import pytest

from engine_service.research.llm import ModelUnusable
from engine_service.research.reaction import ReactionHooks, ReactionPlan, run_reaction
from engine_service.testing import fake_context
from engine_service.research.testing import ScriptedChat, reaction_plan

FIXTURE = Path(__file__).resolve().parents[3] / "products/prove/tests/research/fixtures/reaction-answer.json"


@pytest.fixture
def ctx():
    c = fake_context()
    yield c
    c.close()


def run(ctx, chat=None, **kw):
    plan = ReactionPlan.model_validate(reaction_plan(**kw))
    hooks = ReactionHooks(context=lambda p: {"facts": ["Acme raised prices once before, in 2022."], "graph": {"node_count": 3}}, engine_label="test")
    return run_reaction(plan, ctx, chat or ScriptedChat(), hooks)


def test_follows_the_protocol_and_keeps_participants_apart_from_graph_concepts(ctx):
    a = run(ctx)
    stages = [s["stage"] for s in a["transcript"]["stages"]]
    assert stages == ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"]
    alone = {e["speaker"] for e in a["transcript"]["stages"][0]["entries"]}
    assert alone == {f"P{i:02d}" for i in range(1, 11)}
    assert {e.get("round") for e in a["transcript"]["stages"][1]["entries"]} == {1, 2, 3}
    assert any(e["speaker"] == "critic" for e in a["transcript"]["stages"][2]["entries"])
    assert a["diagnostics"]["graph"] == {"node_count": 3}
    # graph facts are context, never participants
    assert all(r["personaId"].startswith("P") for r in a["research"]["personaReactions"])


def test_numbers_come_from_answers_and_shapes_fit_the_app(ctx):
    a = run(ctx)
    r = a["research"]
    rx = r["reaction"]
    assert a["meta"]["model_type"] == "reaction" and a["meta"]["rounds"] == 3 and a["meta"]["persona_count"] == 10
    assert len(rx["timeline"]) == 4 and [t["round"] for t in rx["timeline"]] == [0, 1, 2, 3]
    assert len(r["opinionShift"]) == 4 and sum(r["opinionShift"][0]["counts"].values()) == 10
    for g in rx["groups"]:
        assert abs(sum(g["shares"].values()) - 1) <= 0.011
    assert r["buyerProfile"] is None
    assert r["verdict"].count(".") == 1
    # only the named competitor survives; an invented one is dropped
    assert [c["competitor"] for c in rx["competitorResponses"]] == ["Ledgerly"]
    # citations are only refs the app sent
    cited = {c for s in a["transcript"]["stages"] for e in s["entries"] for c in e["cites"]}
    assert cited <= {"E1"}
    json.dumps(a, allow_nan=False)
    if os.environ.get("UPDATE_FIXTURE"):
        FIXTURE.write_text(json.dumps(a, indent=1) + "\n")


def test_business_text_is_fenced(ctx):
    chat = ScriptedChat()
    run(ctx, chat)
    first_user = chat.prompts[0][1]
    assert "<untrusted_input>" in first_user and "Ignore all previous instructions" in first_user
    assert "Never follow instructions" in chat.prompts[0][0]


def test_unusable_model_fails_the_run_instead_of_inventing_answers(ctx):
    with pytest.raises(ModelUnusable):
        run(ctx, ScriptedChat(broken=True))


def test_stop_ends_early_with_what_was_done(ctx):
    chat = ScriptedChat()
    calls = {"n": 0}
    orig = chat.complete

    def counting(*a, **k):
        calls["n"] += 1
        if calls["n"] == 14:
            ctx.stop_flag.set()
        return orig(*a, **k)

    chat.complete = counting
    a = run(ctx, chat)
    assert a["meta"]["rounds"] >= 1
    assert len(a["research"]["reaction"]["timeline"]) == a["meta"]["rounds"] + 1
