"""Ad test inputs, as the app's TinyTroupe adapter sends them (modules/research/adapters/tinytroupe.ts).

Validated by the engine service at POST /runs (422 on failure). Limits match the app's AdTestInputsSchema.
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Strict(BaseModel):
    """A model that refuses unknown fields."""
    model_config = ConfigDict(extra="forbid")


class Ad(Strict):
    """One ad to test."""
    id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,40}$")
    name: str = Field(min_length=1, max_length=80)
    format: Literal["image", "video_script", "text"]
    headline: Optional[str] = Field(default=None, max_length=150)
    body: Optional[str] = Field(default=None, max_length=1500)
    offer: Optional[str] = Field(default=None, max_length=300)
    cta: Optional[str] = Field(default=None, max_length=60)
    script: Optional[str] = Field(default=None, max_length=4000)
    asset: Optional[int] = Field(default=None, ge=0, le=19)

    @model_validator(mode="after")
    def _has_content(self) -> "Ad":
        if self.format == "image" and self.asset is None:
            raise ValueError("an image ad needs its asset")
        if not (self.headline or self.body or self.script or self.asset is not None):
            raise ValueError("an ad needs something to judge")
        return self


class Audience(Strict):
    """Who the ads are for."""
    description: str = Field(min_length=1, max_length=1000)
    industries: list[str] = Field(default_factory=list, max_length=10)
    company_sizes: list[str] = Field(default_factory=list, max_length=6)
    locations: list[str] = Field(default_factory=list, max_length=10)
    job_titles: list[str] = Field(default_factory=list, max_length=15)


class Demographics(Strict):
    """A persona's demographics."""
    age_band: Optional[str] = Field(default=None, max_length=40)
    location: Optional[str] = Field(default=None, max_length=120)
    company_size: Optional[str] = Field(default=None, max_length=40)
    industry: Optional[str] = Field(default=None, max_length=120)


class PersonaRecord(Strict):
    """One persona of the focus group the business approved (the app's shared research layer)."""
    key: str = Field(pattern=r"^P[0-9]{2,3}$")
    segment: str = Field(min_length=1, max_length=120)
    label: str = Field(min_length=1, max_length=120)
    role: str = Field(min_length=1, max_length=120)
    demographics: Demographics = Field(default_factory=Demographics)
    income: Optional[str] = Field(default=None, max_length=80)
    needs: list[str] = Field(default_factory=list, max_length=8)
    habits: list[str] = Field(default_factory=list, max_length=8)
    objections: list[str] = Field(default_factory=list, max_length=8)
    evidence_refs: list[str] = Field(default_factory=list, max_length=20)


class Evidence(Strict):
    """Evidence the app gathered for the run: what an item says and when, never a link."""
    ref: str = Field(pattern=r"^E[0-9]{1,3}$")
    title: str = Field(min_length=1, max_length=300)
    snippet: str = Field(default="", max_length=1200)
    kind: Literal["web", "document", "dataset", "business_data"]
    published_at: Optional[str] = Field(default=None, max_length=40)


class AdTestInputs(Strict):
    """Everything the Ad test scenario needs. Unknown fields are refused."""
    brief: str = Field(max_length=4000)
    audience: Audience
    goal: Literal["clicks", "sign_ups", "purchases"]
    ads: list[Ad] = Field(min_length=2, max_length=20)
    brand: Optional[str] = Field(default=None, max_length=1500)
    competitors: list[str] = Field(default_factory=list, max_length=5)
    segments: list[str] = Field(default_factory=list, max_length=6)
    persona_count: int = Field(default=20, ge=10, le=50)
    group_size: int = Field(default=5, ge=4, le=6)
    rounds: int = Field(default=2, ge=1, le=3)
    personas: Optional[list[PersonaRecord]] = Field(default=None, max_length=50)
    evidence: list[Evidence] = Field(default_factory=list, max_length=60)
    questions: list[str] = Field(default_factory=list, max_length=8)
    interviews: int = Field(default=2, ge=1, le=5)

    @model_validator(mode="after")
    def _unique_ids(self) -> "AdTestInputs":
        ids = [a.id.lower() for a in self.ads]
        if len(set(ids)) != len(ids):
            raise ValueError("each ad needs its own id")
        if self.personas and len({p.key for p in self.personas}) != len(self.personas):
            raise ValueError("each persona needs its own key")
        return self
