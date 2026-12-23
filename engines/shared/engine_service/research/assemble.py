# SPDX-License-Identifier: Apache-2.0
"""Helpers that turn what an engine's participants actually said and did into the app's ResearchResult.

Every engine scenario returns ``{research, transcript, meta}`` (see products/prove/research/adapters/http.ts). The app checks
all of it again (ResearchResultSchema, the protocol check, claim tracing), so these helpers aim to produce valid
output, never to make weak output look strong: numbers come from participant answers, quotes are participants' own
words, and nothing here invents a respondent, a source or a confidence figure.
"""
from __future__ import annotations

import os
import re
import time
from collections import Counter
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Iterable, Optional

from .plan import RunPlanInputs

PROTOCOL = ("individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising")
STANCES = ("strong_yes", "yes", "neutral", "no", "strong_no")
_CONTACT = re.compile(r"https?://\S+|www\.\S+|[\w.+-]+@[\w-]+\.[\w.-]+|\+?\d[\d\s().-]{7,}\d", re.I)
_FENCE = re.compile(r"</?untrusted_input>|[⟦⟧]")
_REF = re.compile(r"^E[0-9]{1,3}$")
_WORD_END = r"(?:s|es|ed|ing|ly|er|y|ful|ness|ments?)?\b"

# Concerns grouped by keyword, so the top real concerns come out as stable labels with real quotes behind them.
CONCERNS = (
    ("Price and value", ("price", "expensive", "cost", "afford", "budget", "cheap", "money", "pay", "fee", "value", "income",
                         "currency", "exchange rate", "inflation", "margin")),
    # Before trust: "unreliable electricity" is about access, not about trusting the seller.
    ("Availability and access", ("access", "available", "distribution", "stock", "internet", "infrastructure", "delivery",
                                 "electric", "power supply", "connectiv", "network coverage", "rural", "bandwidth")),
    ("Trust and proof", ("trust", "proof", "evidence", "reviews", "risk", "unknown", "reliable", "honest", "transparen",
                         "privacy", "secur", "fraud", "scam")),
    ("Competition and alternatives", ("competit", "alternative", "rival", "other providers", "spreadsheet", "free tool")),
    ("Awareness and skills", ("aware", "literacy", "skills", "unfamiliar", "understand", "know about", "knowledge")),
    ("Effort and change", ("setup", "set up", "install", "time", "effort", "learn", "training", "complicated", "change")),
    ("Switching and lock-in", ("switch", "contract", "already", "current", "existing", "locked", "cancel")),
    ("Fairness", ("fair", "unfair", "loyal", "existing customers", "notice", "warning")),
    ("Quality and service", ("quality", "service", "support", "slow", "worse", "better")),
    ("Jobs and people", ("job", "staff", "employee", "layoff", "team", "people")),
    ("Rules and regulation", ("regulat", "law", "legal", "licen", "compliance", "policy", "tax")),
    ("Timing", ("now", "later", "next year", "busy", "priority", "wait")),
)



def clean(text: object, n: int) -> str:
    """Plain text, no links, emails, phone numbers or fence markers, at most n characters."""
    s = _FENCE.sub("", _CONTACT.sub("[removed]", str(text or "")))
    s = " ".join(s.split())
    return s if len(s) <= n else s[: max(0, n - 1)].rstrip() + "…"


def one_sentence(text: object, n: int = 300) -> str:
    """The first sentence only (the app's verdict must be one sentence)."""
    s = clean(text, 2000)
    m = re.search(r"[.!?](\s|$)", s)
    s = s[: m.start() + 1] if m else s.rstrip(".") + "."
    s = s.replace("!", ".").replace("?", ".")
    s = re.sub(r"\.(?=.)", ",", s[:-1]) + "." if s.count(".") > 1 else s
    return clean(s, n)


def clamp(v: float, lo: float, hi: float) -> float:
    """Keeps a number inside a range."""
    return max(lo, min(hi, float(v)))


def stance_from_sentiment(s: float) -> str:
    """-100..100 to the app's five stances."""
    if s >= 50:
        return "strong_yes"
    if s >= 15:
        return "yes"
    if s > -15:
        return "neutral"
    if s > -50:
        return "no"
    return "strong_no"


def stance_from_intent(p: float) -> str:
    """0..1 stated likelihood to that stance."""
    return stance_from_sentiment(p * 200 - 100)


def counts(stances: Iterable[str]) -> dict:
    """How many participants took each stance."""
    c = Counter(stances)
    return {s: int(c.get(s, 0)) for s in STANCES}


def cites(refs: Iterable[str], known: set[str], limit: int = 10) -> list[str]:
    """Only refs the app actually sent (E1, E2...)."""
    out: list[str] = []
    for r in refs:
        r = str(r).strip()
        if _REF.match(r) and r in known and r not in out:
            out.append(r)
    return out[:limit]


@lru_cache(maxsize=512)
def _word_pattern(word: str) -> re.Pattern:
    """A list word at the start of a real word ("competit" finds "competitors", "reliable" finds "unreliable"). Words of
    four letters or fewer must be the whole word, give or take an ending: otherwise "fee" finds "feel"."""
    return re.compile(rf"\b(?:un|in|dis)?{re.escape(word)}" + (_WORD_END if len(word) <= 4 else ""), re.I)


def mentions_any(text: str, words: Iterable[str]) -> bool:
    """Whether a text uses any of these words. Plain "is it in the text" filed "I don't know" under "now"."""
    return any(_word_pattern(w).search(text) for w in words)


def concern_label(text: str) -> str:
    """Groups a concern under a theme by its words, so concern themes always have real quotes behind them."""
    for label, words in CONCERNS:
        if mentions_any(text, words):
            return label
    return "Other concerns"


@dataclass
class Mention:
    """One participant raising something, in their own words."""
    persona: str
    text: str
    refs: list[str] = field(default_factory=list)
    weight: float = 1.0  # e.g. how strongly negative


def themes(mentions: list[Mention], population: int, label_of=concern_label, limit: int = 8,
           known: Optional[set[str]] = None) -> list[dict]:
    """Group mentions by label, rank by how many participants raised them, quote a real participant for each.

    Evidence ids are kept only when well formed (E1...) and, given `known`, only those the app sent: a model's
    free text in a cites field must never become an evidence id."""
    by: dict[str, list[Mention]] = {}
    for m in mentions:
        if m.text.strip():
            by.setdefault(label_of(m.text), []).append(m)
    rows = []
    for label, ms in by.items():
        people = {m.persona for m in ms}
        freq = len(people) / max(1, population)
        weight = sum(m.weight for m in ms) / len(ms)
        severity = "high" if freq >= 0.4 or weight >= 0.75 else "medium" if freq >= 0.15 or weight >= 0.4 else "low"
        refs = sorted({str(r).strip() for m in ms for r in m.refs
                       if _REF.match(str(r).strip()) and (known is None or str(r).strip() in known)})[:10]
        rows.append((len(people), label, ms[0].text, freq, severity, refs))
    rows.sort(key=lambda r: (-r[0], r[1]))
    return [{"rank": i + 1, "label": clean(label, 120), "detail": clean(f"{n} participant(s) raised this. For example: \"{quote}\"", 600),
             "frequency": round(min(1.0, freq), 3), "severity": sev, "evidenceIds": refs, "basis": "evidence" if refs else "simulated_opinion"}
            for i, (n, label, quote, freq, sev, refs) in enumerate(rows[:limit])]


class Transcript:
    """The protocol transcript, stage by stage. Speakers are persona keys, "critic" or "moderator"."""

    def __init__(self, known_refs: set[str]):
        self._stages: dict[str, list[dict]] = {s: [] for s in PROTOCOL}
        self._known = known_refs

    def add(self, stage: str, speaker: str, text: str, *, round_: Optional[int] = None, refs: Iterable[str] = ()) -> None:
        if stage not in self._stages:
            raise ValueError(f"unknown stage {stage}")
        e: dict = {"speaker": speaker, "text": clean(text, 2000) or "(no answer)", "cites": cites(refs, self._known)}
        if round_ is not None:
            e["round"] = int(clamp(round_, 1, 10))
        self._stages[stage].append(e)

    def to_dict(self) -> dict:
        return {"stages": [{"stage": s, "entries": self._stages[s][:2000]} for s in PROTOCOL]}


def evidence_list(plan: RunPlanInputs) -> list[dict]:
    """The evidence the app sent, without links (the app puts its own list back after the run)."""
    items = [{"id": e.ref, "title": clean(e.title, 200), "url": None, "kind": e.kind} for e in plan.evidence]
    return items or [{"id": "E0", "title": "Simulated participants (opinions, not facts)", "url": None, "kind": "simulation"}]


def engine_commit() -> str:
    """The pinned upstream commit, from the service's PINNED file."""
    path = Path(os.environ.get("ENGINE_PINNED_FILE", "/app/PINNED"))
    try:
        for line in path.read_text().splitlines():
            if line.startswith("commit="):
                return line.split("=", 1)[1].strip()[:64]
    except OSError:
        pass
    return "unknown"


def meta(model_type: str, llm_model: str, persona_count: int, rounds: int, started: float) -> dict:
    """The run's metadata for the result. The app strips engine and model names before a business sees it."""
    return {"model_type": model_type, "engine_commit": engine_commit(), "llm_model": clean(llm_model, 80) or "unknown",
            "persona_count": int(persona_count), "rounds": int(max(1, rounds)), "duration_ms": int((time.time() - started) * 1000)}


def shift(rounds: list[tuple[int, str, list[str]]]) -> list[dict]:
    """Opinion shift: one point per round, rounds strictly increasing."""
    return [{"round": r, "label": clean(label, 60), "counts": counts(st)} for r, label, st in rounds][:20]
