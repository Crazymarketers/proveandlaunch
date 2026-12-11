# SPDX-License-Identifier: Apache-2.0
"""Mesa engine scenarios. The only file in this service that wires Mesa into the shared research protocol.

``market_entry``: the Market research protocol (engine_service.research.market) with Mesa as the population model.
Participants' stated views come from the model; adoption over the horizon comes from a seeded agent-based model
(scenarios/adoption_model.py), so the quantitative part is reproducible and every assumption is returned.

``adoption``: the agent-based model on its own, with no model calls at all: stated likelihoods in, adoption curve and
sensitivity out. Used for health checks, benchmarks and the super admin's diagnostics.
"""
from __future__ import annotations

import random

from pydantic import BaseModel, Field

from engine_service import RunContext, ScenarioSpec
from engine_service.research.assemble import clamp
from engine_service.research.llm import GatewayChat
from engine_service.research.market import Dynamics, MarketHooks, MarketPlan, Panel, affordability_score, internet_score, run_market
from scenarios.adoption_model import Assumptions, sensitivity, simulate


def assumptions_for(panel: Panel) -> Assumptions:
    """The adoption model's assumptions for one market, from that market's own figures (internet reach, affordability)."""
    net = internet_score(panel.figures)
    aff = panel.figures.affordability if panel.figures else None
    return Assumptions(reach=round(net / 100, 3) if net is not None else 1.0,
                       affordability_factor=round(clamp(1 - aff / 0.4, 0.2, 1.0), 3) if aff is not None else 1.0)


def mesa_adoption(panel: Panel, plan: MarketPlan, horizon: int, rng: random.Random) -> Dynamics:
    """Runs the Mesa word-of-mouth model for one market. Seeded from the market name, so a rerun gives the same answer."""
    stated = list(panel.probability.values())
    a = assumptions_for(panel)
    seed = 1 + sum(ord(c) for c in panel.name)  # same market, same seed: reruns reproduce
    return Dynamics(adoption=simulate(stated, horizon // 3, a, seed),
                    assumptions={**a.__dict__, "seed": seed, "basis": {"reach": "internet users figure" if internet_score(panel.figures) is not None else "assumed 1.0 (no figure)",
                                                                        "affordability_factor": "price share of income" if affordability_score(panel.figures) is not None else "assumed 1.0 (no figure)"}},
                    sensitivity=sensitivity(stated, horizon // 3, a, seed))


def market_entry(inputs: MarketPlan, ctx: RunContext) -> dict:
    """The Market test on Mesa: the shared market protocol with Mesa's adoption model plugged in."""
    return run_market(inputs, ctx, GatewayChat(ctx), MarketHooks(adoption=mesa_adoption, engine_label="mesa"))


class AdoptionInputs(BaseModel):
    """Inputs for running only the adoption model: stated likelihoods and how long to simulate."""
    stated: list[float] = Field(min_length=1, max_length=1000)
    quarters: int = Field(default=8, ge=1, le=12)
    population: int = Field(default=1000, ge=50, le=20_000)
    reach: float = Field(default=1.0, ge=0, le=1)
    seed: int = Field(default=1, ge=0, le=2**31)


def adoption(inputs: AdoptionInputs, ctx: RunContext) -> dict:
    """Runs only the adoption model (for tests and benchmarks). Refuses likelihoods outside 0 to 1."""
    for x in inputs.stated:
        if not 0 <= x <= 1:
            raise ValueError("stated likelihoods are 0 to 1")
    a = Assumptions(population=inputs.population, reach=inputs.reach)
    ctx.report_phase("simulating")
    return {"adoption": simulate(inputs.stated, inputs.quarters, a, inputs.seed), "assumptions": a.__dict__,
            "sensitivity": sensitivity(inputs.stated, inputs.quarters, a, inputs.seed)}


SCENARIOS = {"market_entry": ScenarioSpec(run=market_entry, inputs=MarketPlan),
             "adoption": ScenarioSpec(run=adoption, inputs=AdoptionInputs)}
