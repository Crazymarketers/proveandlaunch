"""End to end on real TinyTroupe v0.7.0 with a fake OpenAI-format model. Skipped where TinyTroupe isn't installed
(the engine image installs it; the app's CI doesn't need it)."""
import pytest

tinytroupe = pytest.importorskip("tinytroupe")

from .. import ad_test  # noqa: E402
from .fake_llm import Handler, start  # noqa: E402
from .test_core import ctx, inputs  # noqa: E402


def test_driver_runs_the_whole_protocol_on_tinytroupe(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    srv, url = start()
    try:
        c = ctx(tmp_path)
        c.llm_base_url = url
        doc = ad_test(inputs(persona_count=10, group_size=5, rounds=1, ads=inputs().ads[:2] + [inputs().ads[1].model_copy(update={"id": "a3", "name": "Third"})]), c)
    finally:
        srv.shutdown()
    assert c.phases == ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"]
    assert doc["partial"] is False
    assert {a["ad_id"] for a in doc["ads"]} == {"a1", "a2", "a3"}
    assert any(a["dims"]["attention"] > 0 for a in doc["ads"])
    assert doc["rewrites"] and doc["rewrites"][0]["headline"] == "Every patient call answered"
    assert 2 <= len(doc["shortlist"]) <= 3
    assert all("/chat/completions" in p or "/embeddings" in p for p in Handler.calls)
    stages = {s["stage"]: s["entries"] for s in doc["transcript"]["stages"]}
    assert list(stages) == ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"]
    assert {e["speaker"] for e in stages["individual_evaluation"]} == {f"P{i:02d}" for i in range(1, 11)}
    assert any(e["speaker"] == "critic" for e in stages["adversarial_review"])
