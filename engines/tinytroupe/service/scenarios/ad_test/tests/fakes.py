"""Deterministic stand-ins for the engine service's RunContext and for the simulated agents. No LLM, no network."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class Asset:
    n: int
    path: Path
    content_type: str


@dataclass
class FakeContext:
    assets: list[Asset] = field(default_factory=list)
    phases: list[str] = field(default_factory=list)
    partials: list[dict] = field(default_factory=list)
    stop_after_phase: str | None = None
    llm_base_url: str = "http://127.0.0.1:9/v1"
    llm_api_key: str = "internal-key"
    llm_model: str = "fake-model"
    run_id: str = "run-1"
    tenant_id: str = "00000000-0000-4000-8000-000000000001"
    workdir: Path | None = None

    def report_phase(self, name: str) -> None:
        self.phases.append(name)

    def save_partial(self, result: dict) -> None:
        self.partials.append(result)

    def last_partial(self) -> dict | None:
        return self.partials[-1] if self.partials else None

    def should_stop(self) -> bool:
        return self.stop_after_phase is not None and self.stop_after_phase in self.phases


def _h(*parts: str) -> int:
    return int(hashlib.sha256("|".join(parts).encode()).hexdigest()[:8], 16)


class FakeAgents:
    """Scores each ad from a hash of (persona, ad), so results are stable and differ between ads and personas."""

    def __init__(self) -> None:
        self.seen: dict[str, list[str]] = {}
        self.prompts: list[str] = []
        self.groups: list[list[str]] = []
        self.images: list[str] = []
        self.interviewed: list[tuple[str, str]] = []
        self.critiqued: list[tuple[str, str, str | None]] = []
        self.critique_answer: dict[str, Any] | None = None

    def make(self, record: dict) -> dict:
        return {"id": record["key"], "segment": record.get("segment") or "All buyers", "role": record["role"]}

    def judge(self, agent: dict, ad_id: str, prompt: str, image_path: str | None) -> dict[str, Any]:
        self.seen.setdefault(agent["id"], []).append(ad_id)
        self.prompts.append(prompt)
        if image_path:
            self.images.append(image_path)
        base = 40 + (_h(agent["id"], ad_id) % 50)
        bonus = 15 if ad_id.endswith("1") else 0
        return {
            "stop_scrolling": min(10, (base + bonus) // 10), "emotion": "curious", "emotion_strength": min(10, (base // 10)),
            "trust": min(10, (base + bonus) // 11), "intent": min(10, (base + bonus) // 10), "differentiation": min(10, base // 12),
            "objections": ["Price unclear"] if base < 60 else [], "reject": base < 50, "strength": "Clear promise", "weakness": "No proof",
            "first_reaction": "Caught my eye.",
            **({"stop_in_first_3s": base >= 60, "sound_off_sense": 4, "brand_recognised_at": 2 + _h(agent["id"], ad_id, "b") % 3,
                "voice_matches_visuals": 7, "stop_watching_at": None if base >= 70 else 3 + _h(agent["id"], ad_id, "s") % 2,
                "why_stop": "Lost me after the logo"} if "stop_watching_at" in prompt else {}),
        }

    def recall(self, agent: dict, ad_names: dict[str, str]) -> list[str]:
        return [i for i in ad_names if _h(agent["id"], i, "r") % 3 != 0]

    def discuss(self, group: list[dict], prompt: str, rounds: int) -> list[dict]:
        self.groups.append([a["id"] for a in group])
        self.prompts.append(prompt)
        return [{"round": r, "agent": a, "text": f"Round {r}: I lean towards the first ad."} for r in range(1, rounds + 1) for a in group]

    def rank(self, agent: dict, ad_ids: list[str]) -> dict[str, Any]:
        order = sorted(ad_ids, key=lambda i: -(_h(agent["id"], i) % 50 + (15 if i.endswith("1") else 0)))
        return {"ranking": order, "changed_mind": _h(agent["id"], "m") % 4 == 0, "stance": "yes", "position": "Would click.", "quote": "Show me the price."}

    def review(self, ad_id: str, prompt: str) -> dict[str, Any]:
        self.prompts.append(prompt)
        return {"findings": ["The claim needs a number to back it"], "survives": True}

    def interview(self, agent: dict, question: str) -> str:
        self.interviewed.append((agent["id"], question))
        return "A real customer story would make me click."

    def rewrite(self, ad_id: str, prompt: str) -> dict[str, Any]:
        self.prompts.append(prompt)
        return {"headline": f"Better {ad_id}", "body": "Leads with the result.", "cta": "See how", "what_changed": ["Led with the result"]}

    def critique(self, ad_id: str, prompt: str, image_path: str | None) -> dict[str, Any]:
        self.critiqued.append((ad_id, prompt, image_path))
        if self.critique_answer is not None:
            return self.critique_answer
        keys = ("hook", "relevance", "clarity", "offer", "trust", "differentiation", "cta", "execution")
        return {"scores": {k: {"score": 3 + (i % 3 == 0), "why": f"{k} is fine", "evidence": ["0:00", "headline", "measured:cta_missing", "9:59"]} for i, k in enumerate(keys)},
                "top_fixes": ["Show the price in the first 3 seconds"]}
