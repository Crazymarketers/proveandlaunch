# SPDX-License-Identifier: Apache-2.0
"""The run plan the app sends with every research run, as engines read it.

The app's generic engine client (products/prove/research/adapters/http.ts) posts
``{brief, audience, inputs, focus_group, evidence, grounding, protocol, market?}``. The top-level keys are snake_case;
everything inside comes from the app's TypeScript types and is camelCase. These models accept exactly that shape.

Unknown keys are ignored (the app may add fields before an engine is updated), but every text field is length capped
so a run can never be handed an unbounded string.
"""
from __future__ import annotations

from typing import Any, Optional

from pydantic import BaseModel, ConfigDict, Field

_IGNORE = ConfigDict(extra="ignore", populate_by_name=True)


def _t(max_len: int, min_len: int = 0):
    return Field(default="" if min_len == 0 else ..., min_length=min_len, max_length=max_len)


class Demographics(BaseModel):
    """A persona's broad demographics. No sensitive attribute is ever inferred."""
    model_config = _IGNORE
    age_band: str = Field(default="", max_length=40, alias="ageBand")
    location: str = Field(default="", max_length=80)
    company_size: str = Field(default="", max_length=40, alias="companySize")
    industry: str = Field(default="", max_length=80)


class Profile(BaseModel):
    """How the persona buys (finding IND-014): their part in the decision, what sets them looking, how they judge options,
    what they use today and where they find out. ``assumed`` names the fields that were guesses, so prompts can say so."""
    model_config = _IGNORE
    buying_role: str = Field(default="", max_length=20, alias="buyingRole")
    trigger: str = Field(default="", max_length=200)
    criteria: list[str] = Field(default_factory=list, max_length=5)
    current_solution: str = Field(default="", max_length=200, alias="currentSolution")
    channels: list[str] = Field(default_factory=list, max_length=5)
    assumed: list[str] = Field(default_factory=list, max_length=5)


class Persona(BaseModel):
    """One approved persona. ``key`` (P01, P02...) is the only id an engine ever sees or returns."""
    model_config = _IGNORE
    key: str = Field(pattern=r"^P[0-9]{2,3}$")
    segment: str = _t(120, 1)
    label: str = _t(120, 1)
    role: str = _t(120, 1)
    demographics: Demographics = Field(default_factory=Demographics)
    income: str = Field(default="", max_length=80)
    needs: list[str] = Field(default_factory=list, max_length=8)
    habits: list[str] = Field(default_factory=list, max_length=8)
    objections: list[str] = Field(default_factory=list, max_length=8)
    evidence_refs: list[str] = Field(default_factory=list, max_length=20, alias="evidenceRefs")
    # Optional: focus groups approved before profiles existed arrive without one, and describe() reads the same as before.
    profile: Profile | None = None

    def describe(self) -> str:
        """Plain words for a prompt. Still business-supplied text: callers fence it."""
        d = self.demographics
        parts = [f"{self.label}, {self.role} ({self.segment})"]
        where = ", ".join(x for x in (d.location, d.industry, d.company_size and f"company size {d.company_size}",
                                      d.age_band and f"age {d.age_band}") if x)
        if where:
            parts.append(where)
        if self.income:
            parts.append(f"income {self.income}")
        if self.needs:
            parts.append("needs: " + "; ".join(self.needs))
        if self.habits:
            parts.append("habits: " + "; ".join(self.habits))
        if self.objections:
            parts.append("usual objections: " + "; ".join(self.objections))
        pr = self.profile
        if pr:
            roles = {"decides": "decides on the purchase", "uses": "would use it", "influences": "influences the decision",
                     "doubts": "is likely to say no"}
            for text, field in ((roles.get(pr.buying_role, ""), "buyingRole"), (pr.trigger and f"starts looking when: {pr.trigger}", "trigger"),
                                (pr.criteria and "judges options by: " + "; ".join(pr.criteria), "criteria"),
                                (pr.current_solution and f"uses today: {pr.current_solution}", "currentSolution"),
                                (pr.channels and "finds out through: " + "; ".join(pr.channels), "channels")):
                if text:
                    # A guessed detail is said to be a guess, so the simulated person holds it loosely.
                    parts.append(f"{text} (assumed)" if field in pr.assumed else text)
        return ". ".join(parts)


class Group(BaseModel):
    """One group in the approved focus group."""
    model_config = _IGNORE
    name: str = _t(120, 1)
    count: int = Field(ge=0, le=10_000)


class FocusGroup(BaseModel):
    """The focus group a person approved before the run."""
    model_config = _IGNORE
    groups: list[Group] = Field(default_factory=list, max_length=20)
    personas: list[Persona] = Field(min_length=1, max_length=1000)


class Evidence(BaseModel):
    """An evidence item without its link: engines never see or return URLs."""
    model_config = _IGNORE
    ref: str = Field(pattern=r"^E[0-9]{1,3}$")
    title: str = _t(300, 1)
    snippet: str = Field(default="", max_length=2000)
    kind: str = Field(default="web", pattern=r"^(web|document|dataset|business_data)$")
    published_at: Optional[str] = Field(default=None, alias="publishedAt", max_length=20)


class Phrase(BaseModel):
    """A real customer phrase from Learning, used to ground personas in real language."""
    model_config = _IGNORE
    text: str = _t(300, 1)
    category: str = Field(default="", max_length=60)
    share: float = Field(default=0, ge=0, le=1)


class Grounding(BaseModel):
    """Real customer phrases for one segment."""
    model_config = _IGNORE
    segment: str = _t(120, 1)
    phrases: list[Phrase] = Field(default_factory=list, max_length=20)


class Protocol(BaseModel):
    """The protocol stages and rounds this run must follow."""
    model_config = _IGNORE
    stages: list[str] = Field(default_factory=list, max_length=10)
    rounds: int = Field(default=1, ge=1, le=10)
    interviews: int = Field(default=1, ge=0, le=200)
    questions: list[str] = Field(default_factory=list, max_length=12)


class Figure(BaseModel):
    """One figure for a market, from the app's own cached public data."""
    model_config = _IGNORE
    indicator: str = _t(40, 1)
    label: str = _t(80, 1)
    value: float
    unit: str = Field(default="", max_length=40)
    year: int = Field(ge=1960, le=2100)


class MarketFigures(BaseModel):
    """One market's figures. Engines may only cite these, never invent numbers."""
    model_config = _IGNORE
    name: str = _t(80, 1)
    country_code: str = Field(alias="countryCode", pattern=r"^[A-Z]{2}$")
    evidence_id: Optional[str] = Field(default=None, alias="evidenceId", pattern=r"^E[0-9]{1,3}$")
    affordability: Optional[float] = Field(default=None, ge=0)
    figures: list[Figure] = Field(default_factory=list, max_length=12)


class MarketContext(BaseModel):
    """Every market's figures for a Market run."""
    model_config = _IGNORE
    yearly_usd: Optional[float] = Field(default=None, alias="yearlyUsd", ge=0)
    markets: list[MarketFigures] = Field(default_factory=list, max_length=10)


class Audience(BaseModel):
    """Who the brief is aimed at."""
    model_config = _IGNORE
    description: str = Field(default="", max_length=2000)
    job_titles: list[str] = Field(default_factory=list, alias="jobTitles", max_length=15)
    industries: list[str] = Field(default_factory=list, max_length=10)
    locations: list[str] = Field(default_factory=list, max_length=10)


class RunPlanInputs(BaseModel):
    """What POST /runs carries in ``inputs`` for every research model. ``inputs`` is the model's own input shape."""
    model_config = _IGNORE
    brief: str = _t(4000, 1)
    audience: Audience = Field(default_factory=Audience)
    inputs: dict[str, Any] = Field(default_factory=dict)
    focus_group: FocusGroup
    evidence: list[Evidence] = Field(default_factory=list, max_length=60)
    grounding: list[Grounding] = Field(default_factory=list, max_length=20)
    protocol: Protocol = Field(default_factory=Protocol)
    market: Optional[MarketContext] = None

    @property
    def personas(self) -> list[Persona]:
        return self.focus_group.personas

    def evidence_refs(self) -> set[str]:
        return {e.ref for e in self.evidence}
