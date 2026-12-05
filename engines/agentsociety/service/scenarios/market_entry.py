# SPDX-License-Identifier: Apache-2.0
"""The Market research model on AgentSociety 2: AgentSociety agents decide, quarter by quarter, whether to buy.

What runs where:

- **Agents** are agentsociety2 agents (``MarketBuyerAgent``, an ``AgentBase``): their own workspace (profile, history),
  agentsociety2's LLM dispatcher (litellm, retries, token stats) pointed at the run's metering gateway, and its
  trace/replay writers.
- **The market world** is a small in-process environment (``MarketWorld``) that the agents query and report to through
  agentsociety2's own ``ask_env`` interface. It answers two fixed requests deterministically.

Why not agentsociety2's own env router: it turns each request into model-written Python and executes it. We don't run
model-written code in a service that holds business data (see engines/README.md, security rule), so the world here is
plain code. Everything else about the agents is upstream behaviour.

The shared Market protocol (engine_service.research.market) runs around this: stated views, yearly discussion, critic,
interviews and the result. This file only supplies the population dynamics.
"""
from __future__ import annotations

import asyncio
import json
import os
import random
import re
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from engine_service.prompts import NOTICE, fence
from engine_service.research.assemble import clean
from engine_service.research.market import Dynamics, MarketPlan, Panel

STATE, SUBMIT = "market_state", "submit_decision"


class MarketWorld:
    """One market's state. Satisfies agentsociety2's EnvLike protocol for the two requests our agents make."""

    def __init__(self, panel: Panel, price: str, product: str, facts: str):
        self.panel, self.price, self.product, self.facts = panel, price, product, facts
        self.quarter = 0
        self.adopted: dict[str, int] = {}  # agent name -> quarter bought
        self.reasons: list[str] = []
        self._pending: dict[str, tuple[bool, str]] = {}
        self.t = datetime(2026, 1, 1)

    async def ask(self, ctx: dict, instruction: str, readonly: bool = False, template_mode: bool = False,
                  trace_id: str | None = None, parent_span_id: str | None = None) -> tuple[dict, str]:
        if instruction == STATE:
            n = max(1, len(self.panel.personas))
            state = {"quarter": self.quarter, "adopted_share": round(len(self.adopted) / n, 3),
                     "recent_reasons": self.reasons[-3:], "product": self.product, "price": self.price, "facts": self.facts}
            return {**ctx, "state": state}, json.dumps(state)
        if instruction == SUBMIT and not readonly:
            v = ctx.get("variables") or {}
            name = str(v.get("agent_name", ""))
            self._pending[name] = (bool(v.get("buy")), clean(v.get("reason", ""), 300))
            return ctx, "ok"
        return ctx, "unsupported request"  # never executes anything it doesn't know

    def set_current_time(self, t: Any) -> None:
        self.t = t

    async def step(self, tick: int, t: Any) -> None:
        for name, (buy, reason) in self._pending.items():
            if buy and name not in self.adopted:
                self.adopted[name] = self.quarter + 1
                if reason:
                    self.reasons.append(reason)
        self._pending.clear()
        self.quarter += 1
        self.t = t

    async def get_world_description(self) -> str:
        return f"A market for {self.product} at {self.price}."


def _agent_class():
    from agentsociety2.agent.base import AgentBase  # noqa: PLC0415

    class MarketBuyerAgent(AgentBase):
        """A simulated person in one market who decides each quarter whether to buy (agentsociety2 agent)."""

        @classmethod
        def init_description(cls) -> str:
            return "MarketBuyerAgent: decides each quarter whether to buy a product at a price."

        @classmethod
        def create(cls, workspace_path: Path, profile: dict, config: dict) -> None:
            workspace_path = Path(workspace_path)
            workspace_path.mkdir(parents=True, exist_ok=True)
            (workspace_path / "config.json").write_text(json.dumps(config or {}), encoding="utf-8")
            (workspace_path / "AGENT.json").write_text(json.dumps({"id": int(profile["id"]), "name": str(profile["name"]), "profile": profile,
                                                                   "step_count": 0, "history": []}), encoding="utf-8")

        @classmethod
        async def from_workspace(cls, workspace_path: Path, service_proxy: Any) -> "MarketBuyerAgent":
            agent = cls()
            meta = json.loads((Path(workspace_path) / "AGENT.json").read_text(encoding="utf-8"))
            agent._id, agent._name, agent._profile = int(meta["id"]), str(meta["name"]), dict(meta["profile"])
            agent._config = json.loads((Path(workspace_path) / "config.json").read_text(encoding="utf-8"))
            agent._bind_services(service_proxy)
            agent._step_count = int(meta.get("step_count", 0))
            agent.history = list(meta.get("history", []))
            agent.bought = False
            return agent

        async def to_workspace(self, workspace_path: Path) -> None:
            (Path(workspace_path) / "AGENT.json").write_text(json.dumps({"id": self._id, "name": self._name, "profile": self._profile,
                                                                         "step_count": self._step_count, "history": self.history}), encoding="utf-8")

        async def ask(self, message: str, readonly: bool = True, *, t: datetime | None = None) -> str:
            r = await self.acompletion([{"role": "user", "content": f"{self._profile['about']}\n\n{message}"}], stream=False)
            return (r.choices[0].message.content or "") if r and r.choices else ""

        async def step(self, tick: int, t: datetime) -> str:
            self._step_count += 1
            if self.bought:
                return f"{self._name}: already bought"
            _, answer = await self.ask_env({}, STATE, readonly=True)
            s = json.loads(answer)
            prompt = (f"{NOTICE}\n{self._profile['about']}\nYour earlier view: {self._profile['likelihood']:.2f} likely to buy within a year.\n"
                      f"Product: {fence(s['product'])}\nPrice: {s['price']}.\n{s['facts']}"
                      f"Quarter {s['quarter'] + 1}. About {round(100 * s['adopted_share'])}% of people like you have bought it so far.\n"
                      f"What some buyers said:\n{fence(chr(10).join(s['recent_reasons']) or 'nothing yet')}\n"
                      "Do you buy it this quarter? Reply only: YES - <short reason> or NO - <short reason>.")
            r = await self.acompletion([{"role": "user", "content": prompt}], stream=False, max_tokens=200)
            text = ((r.choices[0].message.content or "") if r and r.choices else "").strip()
            m = re.match(r"^\W*(yes|no)\b\W*(.*)$", text, re.I | re.S)
            if not m:
                raise ValueError("the agent's decision was not YES or NO")
            buy = m.group(1).lower() == "yes"
            self.history.append({"quarter": s["quarter"] + 1, "buy": buy})
            await self.ask_env({"variables": {"agent_name": self._name, "buy": buy, "reason": m.group(2)[:300]}}, SUBMIT, readonly=False)
            self.bought = buy
            return f"{self._name}: {'bought' if buy else 'waited'}"

    return MarketBuyerAgent


def agentsociety_adoption(ctx):
    """The population hook for the shared Market protocol: one AgentSociety agent per participant, one step a quarter."""

    def hook(panel: Panel, plan: MarketPlan, horizon: int, rng: random.Random) -> Dynamics:
        from agentsociety2.agent.service_proxy import build_service_proxy  # noqa: PLC0415

        mi = plan.market_inputs()
        pr = mi.product.price
        facts = "".join(f"- {x.label}: {x.value:g} {x.unit} ({x.year})\n" for x in (panel.figures.figures if panel.figures else []))
        world = MarketWorld(panel, f"{pr.amount:g} {pr.currency} {pr.period.replace('_', ' ')}", f"{mi.product.name} ({mi.product.category})",
                            f"Official figures:\n{facts}" if facts else "")
        run_dir = ctx.workdir / "society" / re.sub(r"[^a-z0-9]+", "-", panel.name.lower())[:40] / str(rng.randint(0, 10**9))
        run_dir.mkdir(parents=True, exist_ok=True)
        Agent = _agent_class()

        async def play() -> list[float]:
            proxy = build_service_proxy(world, run_dir=run_dir, trace=False, replay=False)
            agents = []
            for i, p in enumerate(panel.personas):
                ws = run_dir / "agents" / p.key
                Agent.create(ws, {"id": i + 1, "name": p.key, "about": "You are a simulated person. About you:\n" + fence(p.describe()),
                                  "likelihood": float(panel.probability.get(p.key, 0.0))}, {})
                agents.append((ws, await Agent.from_workspace(ws, proxy)))
            curve = [0.0]
            t = world.t
            for _q in range(horizon // 3):
                if ctx.should_stop():
                    break
                await asyncio.gather(*(a.step(1, t) for _, a in agents))
                t = t + timedelta(days=91)
                await world.step(1, t)
                curve.append(round(100 * len(world.adopted) / max(1, len(agents)), 3))
            for ws, a in agents:
                await a.to_workspace(ws)
            return curve

        curve = asyncio.run(play())
        curve += [curve[-1]] * (horizon // 3 + 1 - len(curve))
        return Dynamics(adoption=curve, assumptions={"population": len(panel.personas), "decisions": "one AgentSociety agent per participant, one decision a quarter",
                                                     "buyers_stay": True, "world": "in-process market state (no model-written code)"},
                        sensitivity={"note": "Run the same study on the Mesa engine for a sensitivity sweep."})

    return hook
