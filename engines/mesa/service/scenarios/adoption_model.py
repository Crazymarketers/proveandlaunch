# SPDX-License-Identifier: Apache-2.0
"""Word-of-mouth adoption as a Mesa agent-based model. No model calls: given the same inputs and seed, the same result.

Each simulated person has their own chance of buying on their own each quarter (drawn from what the market's panel
said, discounted because stated intent overstates real buying) and is pushed by the share of people they know who
have already bought (imitation). Only people the product can reach (for online products, the share who use the
internet) can buy. These are the Bass diffusion model's two forces, played out agent by agent on a seeded network.

Every assumption is returned with the result, and a sensitivity sweep shows how much the outcome depends on each one.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass

import mesa


@dataclass(frozen=True)
class Assumptions:
    """The adoption model's assumptions, each with its source, so results can say what they rest on."""
    population: int = 1000            # simulated people per market (not the real market size)
    intent_discount: float = 0.3      # share of stated yearly intent that turns into buying on one's own
    imitation_per_year: float = 0.38  # Bass q, the average across published diffusion studies
    contacts: int = 8                 # people each person hears from
    reach: float = 1.0                # share of the population the product can reach (0..1)
    affordability_factor: float = 1.0 # 1 = price is no extra barrier; lower when the price is a large share of income


class Person(mesa.Agent):
    """One simulated person who may buy on their own or after hearing from others (Bass-style)."""
    def __init__(self, model: "AdoptionModel", own_rate: float, reachable: bool):
        super().__init__(model)
        self.own_rate = own_rate      # quarterly chance of buying unprompted
        self.reachable = reachable
        self.adopted = False
        self.contacts: list["Person"] = []

    def step(self) -> None:
        if self.adopted or not self.reachable:
            return
        a = self.model.assumptions
        told = sum(1 for c in self.contacts if c.adopted) / max(1, len(self.contacts))
        q_quarter = a.imitation_per_year / 4
        p = (self.own_rate + q_quarter * told) * a.affordability_factor
        if self.random.random() < min(1.0, p):
            self.adopted = True


class AdoptionModel(mesa.Model):
    """One market. ``stated`` are the panel's stated yearly likelihoods to buy (0..1)."""

    def __init__(self, stated: list[float], assumptions: Assumptions, seed: int):
        super().__init__(rng=seed)
        if not stated:
            raise ValueError("no stated views to start from")
        self.assumptions = assumptions
        for _ in range(assumptions.population):
            yearly = self.random.choice(stated) * assumptions.intent_discount
            quarterly = 1 - (1 - min(0.999, yearly)) ** 0.25
            Person(self, quarterly, self.random.random() < assumptions.reach)
        people = list(self.agents)
        for person in people:
            person.contacts = self.random.sample(people, min(assumptions.contacts, len(people) - 1))
        self.datacollector = mesa.DataCollector(model_reporters={"adopted_pct": lambda m: 100 * sum(1 for x in m.agents if x.adopted) / len(m.agents)})
        self.datacollector.collect(self)

    def step(self) -> None:
        self.agents.shuffle_do("step")
        self.datacollector.collect(self)


def simulate(stated: list[float], quarters: int, assumptions: Assumptions, seed: int) -> list[float]:
    """Adoption percent at quarter 0..quarters."""
    m = AdoptionModel(stated, assumptions, seed)
    for _ in range(quarters):
        m.step()
    return [round(float(x), 3) for x in m.datacollector.get_model_vars_dataframe()["adopted_pct"].tolist()]


def sensitivity(stated: list[float], quarters: int, base: Assumptions, seed: int) -> dict:
    """Final adoption when one assumption moves, the rest held: how much the answer leans on each."""
    out = {"base": simulate(stated, quarters, base, seed)[-1]}
    for name, lo, hi in (("intent_discount", 0.15, 0.45), ("imitation_per_year", 0.19, 0.57), ("reach", max(0.0, base.reach - 0.2), min(1.0, base.reach + 0.2))):
        out[name] = {str(v): simulate(stated, quarters, Assumptions(**{**asdict(base), name: v}), seed)[-1] for v in (round(lo, 2), round(hi, 2))}
    return out
