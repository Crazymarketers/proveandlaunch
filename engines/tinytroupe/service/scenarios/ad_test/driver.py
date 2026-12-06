"""The Agents implementation on TinyTroupe v0.7.0 (a6244b3). The only file in this scenario that imports TinyTroupe.

TinyTroupe's OpenAI client is pointed at the engine service's metering gateway (ctx.llm_base_url, with an internal
key), never at a real provider with a real key; the gateway counts tokens and stops the run at the budget.
"""
from __future__ import annotations

import os
import tempfile
from typing import Any

from .core import parse_json


def guard_memory_consolidation() -> None:
    """Upstream TinyPerson calls `EpisodicConsolidator().process(...).get(...)`, and process() returns None when the
    model's answer can't be parsed as JSON (seen with a 3B local model, 44 minutes into a run). Memory consolidation
    is an optimisation, not part of the protocol: treat an unparseable answer as nothing to consolidate."""
    from tinytroupe.agent.memory import EpisodicConsolidator

    if getattr(EpisodicConsolidator.process, "_pal_guarded", False):
        return
    original = EpisodicConsolidator.process

    def process(self, *args, **kwargs):
        result = original(self, *args, **kwargs)
        return {} if result is None else result

    process._pal_guarded = True
    EpisodicConsolidator.process = process


class TinyTroupeAgents:
    """The real agent backend for the Ad test: TinyTroupe personas, discussions and expert reviewers behind the Agents protocol."""
    def __init__(self, ctx: Any) -> None:
        # TinyTroupe writes its log into the working directory; the image's own folders are read-only.
        os.chdir(getattr(ctx, "workdir", None) or tempfile.gettempdir())
        os.environ["OPENAI_BASE_URL"] = ctx.llm_base_url
        os.environ["OPENAI_API_KEY"] = ctx.llm_api_key
        import tinytroupe  # noqa: F401  (reads config on import)
        from tinytroupe import config_manager
        from tinytroupe.agent import TinyPerson
        from tinytroupe.environment import TinyWorld

        model = getattr(ctx, "llm_model", None)
        if model:
            config_manager.update("model", model)
            config_manager.update("vision_model", model)
        config_manager.update("vision_detail", "low")  # cheaper image looks; matches the app's estimate
        config_manager.update("cache_api_calls", False)
        guard_memory_consolidation()
        self._Person = TinyPerson
        self._World = TinyWorld
        self._n = 0

    def _unique(self, base: str) -> str:
        self._n += 1
        return f"{base} #{self._n}"

    def _talk(self, agent: Any) -> str:
        try:
            return agent.pop_actions_and_get_contents_for("TALK", only_last_action=False) or ""
        except Exception:  # no TALK action at all
            return ""

    def make(self, record: dict) -> Any:
        """Creates one TinyTroupe person from a persona record."""
        p = self._Person(self._unique(record["key"]))
        p.define("occupation", {"title": record["role"]})
        if record.get("label"):
            p.define("persona", record["label"])
        demo = {k: v for k, v in (record.get("demographics") or {}).items() if v}
        if demo:
            p.define("demographics", demo)
        for key in ("income", "segment"):
            if record.get(key):
                p.define(key, record[key])
        for key, label in (("needs", "needs"), ("habits", "habits"), ("objections", "typical_objections")):
            if record.get(key):
                p.define(label, record[key])
        p._ad_test_key = record["key"]
        return p

    def judge(self, agent: Any, ad_id: str, prompt: str, image_path: str | None) -> dict:
        """Shows one ad (with its image, if any) to a persona and returns their scored reaction."""
        if image_path:
            agent.see_and_act(images=[image_path], description=prompt)
        else:
            agent.listen_and_act(prompt)
        return parse_json(self._talk(agent))

    def recall(self, agent: Any, ad_names: dict[str, str]) -> list[str]:
        """Asks a persona which ads they still remember."""
        from .prompts import RECALL

        labels = "\n".join(f"- {i}: {n}" for i, n in ad_names.items())
        agent.listen_and_act(RECALL.format(labels=labels))
        got = parse_json(self._talk(agent)).get("remembered", [])
        by_name = {n.lower(): i for i, n in ad_names.items()}
        return [x if x in ad_names else by_name.get(str(x).lower(), "") for x in got if isinstance(x, str)]

    def discuss(self, group: list[Any], prompt: str, rounds: int) -> list[dict]:
        """Runs a group discussion for the given rounds and returns what each persona said."""
        world = self._World(self._unique("Ad discussion"), group)
        world.make_everyone_accessible()
        world.broadcast(prompt)
        said: list[dict] = []
        for rd in range(1, rounds + 1):
            world.run(1)
            for agent in group:
                text = self._talk(agent)
                if text:
                    said.append({"round": rd, "agent": agent, "text": text})
        return said

    def rank(self, agent: Any, ad_ids: list[str]) -> dict:
        """Asks a persona to rank the ads."""
        from .prompts import RANK

        agent.listen_and_act(RANK.format(goal_verb="act on it", labels="\n".join(f"- {i}" for i in ad_ids)))
        return parse_json(self._talk(agent))

    def _expert(self, title: str) -> Any:
        p = self._Person(self._unique(title))
        p.define("occupation", {"title": title})
        return p

    def review(self, ad_id: str, prompt: str) -> dict:
        """A sceptical expert reviews one ad."""
        r = self._expert("Sceptical advertising reviewer")
        r.listen_and_act(prompt)
        return parse_json(self._talk(r))

    def interview(self, agent: Any, question: str) -> str:
        """Asks a persona one interview question."""
        agent.listen_and_act(question)
        return self._talk(agent)

    def rewrite(self, ad_id: str, prompt: str) -> dict:
        """A copywriter suggests a rewrite of one ad."""
        w = self._expert("Direct-response copywriter")
        w.listen_and_act(prompt)
        return parse_json(self._talk(w))

    def critique(self, ad_id: str, prompt: str, image_path: str | None) -> dict:
        """A senior creative strategist scores one ad on the craft rubric, looking at its image or storyboard when there is one."""
        c = self._expert("Senior creative strategist")
        if image_path:
            c.see_and_act(images=[image_path], description=prompt)
        else:
            c.listen_and_act(prompt)
        return parse_json(self._talk(c))
