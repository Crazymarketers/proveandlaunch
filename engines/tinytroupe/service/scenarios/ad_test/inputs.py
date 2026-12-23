"""Ad test inputs, as the app's TinyTroupe adapter sends them (products/prove/research/adapters/tinytroupe.ts).

Validated by the engine service at POST /runs (422 on failure). Limits match the app's AdTestInputsSchema.
"""
from __future__ import annotations

from typing import Annotated, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Strict(BaseModel):
    """A model that refuses unknown fields."""
    model_config = ConfigDict(extra="forbid")


Sec = Annotated[float, Field(ge=0, le=600)]
"""Seconds into a video or audio ad."""


class Seen(Strict):
    """What the vision model saw in one key frame (the app's media service, checked by the app)."""
    t: Sec
    why: Literal["hook", "cut", "end", "fill", "frame"] = "frame"
    text_on_screen: list[str] = Field(default_factory=list, max_length=12)
    product_visible: bool = False
    brand_visible: bool = False
    cta_visible: bool = False
    price_or_offer: list[str] = Field(default_factory=list, max_length=6)
    interpreted: list[str] = Field(default_factory=list, max_length=6)

    @model_validator(mode="after")
    def _short(self) -> "Seen":
        for xs in (self.text_on_screen, self.price_or_offer, self.interpreted):
            if any(len(x) > 200 for x in xs):
                raise ValueError("frame notes are up to 200 characters")
        return self


class Line(Strict):
    """One line of the speech-to-text transcript."""
    start: Sec
    end: Sec
    text: str = Field(min_length=1, max_length=500)


class Sound(Strict):
    """Measured sound facts (loudness, silences, speech)."""
    loudness_lufs: Optional[float] = Field(default=None, ge=-120, le=10)
    speech_share: Optional[float] = Field(default=None, ge=0, le=1)
    words_per_minute: Optional[float] = Field(default=None, ge=0, le=1000)
    silences: list[tuple[Sec, Sec]] = Field(default_factory=list, max_length=50)


class Measured(Strict):
    """A measured problem from the media service's timeline (hook empty, CTA missing, too quiet...)."""
    code: str = Field(pattern=r"^[a-z_]{2,40}$")
    severity: Literal["high", "medium", "low"]
    range: str = Field(max_length=20)
    message: str = Field(min_length=1, max_length=300)


class Media(Strict):
    """What was seen and heard in an uploaded image, video or audio ad. The storyboard (video) or image is the ad's asset."""
    kind: Literal["image", "video", "audio"]
    duration_s: Optional[float] = Field(default=None, ge=0, le=600)
    aspect: Optional[Literal["vertical", "square", "landscape"]] = None
    has_audio: Optional[bool] = None
    frames: list[Seen] = Field(default_factory=list, max_length=24)
    transcript: list[Line] = Field(default_factory=list, max_length=400)
    sound: Optional[Sound] = None
    measured: list[Measured] = Field(default_factory=list, max_length=40)
    coverage: Literal["complete", "partial"] = "complete"
    limitations: list[str] = Field(default_factory=list, max_length=10)


class Ad(Strict):
    """One ad to test."""
    id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,40}$")
    name: str = Field(min_length=1, max_length=80)
    format: Literal["image", "video_script", "text", "video", "audio"]
    headline: Optional[str] = Field(default=None, max_length=150)
    body: Optional[str] = Field(default=None, max_length=1500)
    offer: Optional[str] = Field(default=None, max_length=300)
    cta: Optional[str] = Field(default=None, max_length=60)
    script: Optional[str] = Field(default=None, max_length=4000)
    asset: Optional[int] = Field(default=None, ge=0, le=19)
    media: Optional[Media] = None

    @model_validator(mode="after")
    def _has_content(self) -> "Ad":
        if self.format in ("image", "video") and self.asset is None:
            raise ValueError(f"a {self.format} ad needs its asset")
        if self.format in ("video", "audio") and (self.media is None or self.media.kind != self.format):
            raise ValueError(f"a {self.format} ad needs what was seen and heard in it")
        if self.media is not None and self.media.kind != self.format:
            raise ValueError("media only goes with an image, video or audio ad of the same kind")
        if self.format == "audio" and self.asset is not None:
            raise ValueError("an audio ad has no picture")
        if not (self.headline or self.body or self.script or self.asset is not None or self.media is not None):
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
