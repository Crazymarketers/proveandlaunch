# SPDX-License-Identifier: Apache-2.0
"""The focus group scenario with a stand-in for TinyTroupe, so the answer's shape is checked without a model."""
import sys
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engine_service.testing import fake_context  # noqa: E402


class Person:
    """Answers the way TinyTroupe does: the words of every TALK action joined into one text."""
    def __init__(self, name):
        self.name = name

    def define(self, *_):
        pass

    def listen_and_act(self, _):
        pass

    def pop_actions_and_get_contents_for(self, _kind, _only_last):
        return "I would buy it."


def test_an_answer_comes_back_as_words_not_spaced_out_letters(monkeypatch):
    agent = types.ModuleType("tinytroupe.agent")
    agent.TinyPerson = Person
    monkeypatch.setitem(sys.modules, "tinytroupe", types.ModuleType("tinytroupe"))
    monkeypatch.setitem(sys.modules, "tinytroupe.agent", agent)
    import runner
    monkeypatch.setattr(runner, "_prepare", lambda ctx: None)
    ctx = fake_context()
    try:
        out = runner.focus_group(runner.FocusGroupInputs(pitch="Tea", question="Would you buy it?",
                                                         personas=[{"name": "Ada"}, {"name": "Bo"}]), ctx)
    finally:
        ctx.close()
    assert [a["answer"] for a in out["answers"]] == ["I would buy it."] * 2
