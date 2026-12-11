# SPDX-License-Identifier: Apache-2.0
"""The Market research protocol, shared by the engines that can run it (AgentSociety 2 by default; Mesa and AgentTorch
plug in their own population dynamics).

A run, every step real:

1. Stated views: each participant (one panel per market) says how likely they are to buy at this price within a year,
   why, and what stops them. Model calls through the run's gateway.
2. Population dynamics, the engine's part: from those views and the market's own figures, the engine simulates
   adoption quarter by quarter (AgentSociety: LLM agents deciding each quarter; Mesa: a seeded agent-based word-of-mouth
   model; AgentTorch: the same as tensors). Explicit assumptions are returned with the result.
3. Discussion: once a simulated year, participants see how many around them bought and why, and may change their view.
4. A critic challenges the ranking; interviews; an assessment per market (entry plan, localisation, risks).

Figures are only ever the app's own (World Bank, sent in the plan). A reason based on a figure cites that market's
evidence item; the app checks this again (traceMarket). Nothing here turns stated purchase intent into a conversion
probability: adoption is simulated uptake under stated assumptions, labelled as simulation.
"""
from __future__ import annotations

import random
import time
from dataclasses import dataclass, field
from typing import Callable, Optional

from pydantic import BaseModel, ConfigDict, Field

from ..prompts import fence
from .assemble import Mention, Transcript, cites, clamp, clean, concern_label, evidence_list, meta, one_sentence, shift, stance_from_intent, themes
from .llm import Chat, ask_json
from .plan import MarketFigures, Persona, RunPlanInputs

DIMENSIONS = ("purchasing", "affordability", "culturalFit", "techReadiness", "distribution", "regulation", "growth")
MODES = ("direct", "partner", "distributor", "online_only", "pilot_city")
AREAS = ("language", "payments", "pricing", "product", "support", "legal", "marketing")


class View(BaseModel):
    """A participant's first view of the product at its price, before hearing from anyone."""
    model_config = ConfigDict(extra="ignore")
    adopt_probability: float = Field(ge=0, le=1, description="how likely you are to buy within 12 months at this price, 0 to 1")
    reason: str = Field(min_length=1, max_length=600)
    barriers: list[str] = Field(default_factory=list, max_length=3)
    cites: list[str] = Field(default_factory=list, max_length=5)


class Rethink(BaseModel):
    """A participant's view after seeing uptake and peers' reasons."""
    model_config = ConfigDict(extra="ignore")
    adopt_probability: float = Field(ge=0, le=1)
    says: str = Field(min_length=1, max_length=400, description="what you say to others about it now")


class Localise(BaseModel):
    """What a market needs changed (price, language, channel...)."""
    model_config = ConfigDict(extra="ignore")
    area: str = Field(pattern="^(" + "|".join(AREAS) + ")$")
    need: str = Field(min_length=1, max_length=300)


class Risk(BaseModel):
    """One risk in a market and how serious it is."""
    model_config = ConfigDict(extra="ignore")
    risk: str = Field(min_length=1, max_length=200)
    level: str = Field(pattern=r"^(low|medium|high)$")


class Assessment(BaseModel):
    """Judgement calls per market. Scored dimensions here are AI judgement and labelled as such."""
    model_config = ConfigDict(extra="ignore")
    cultural_fit: int = Field(ge=0, le=100)
    distribution: int = Field(ge=0, le=100)
    regulation: int = Field(ge=0, le=100, description="100 = easy to comply, 0 = blocking rules")
    growth: int = Field(ge=0, le=100)
    reason: str = Field(min_length=1, max_length=400)
    entry_mode: str = Field(pattern="^(" + "|".join(MODES) + ")$")
    first_steps: list[str] = Field(default_factory=list, max_length=5)
    channels: list[str] = Field(default_factory=list, max_length=5)
    pricing_advice: str = Field(min_length=1, max_length=300)
    localisation: list[Localise] = Field(default_factory=list, max_length=6)
    risks: list[Risk] = Field(default_factory=list, max_length=5)


class Critique(BaseModel):
    """The critic's challenge to the emerging conclusion (the adversarial review step)."""
    model_config = ConfigDict(extra="ignore")
    challenge: str = Field(min_length=1, max_length=1200)
    cross_market_notes: list[str] = Field(default_factory=list, max_length=3)


class Answer(BaseModel):
    """A participant's interview answer."""
    model_config = ConfigDict(extra="ignore")
    answer: str = Field(min_length=1, max_length=1500)


class Price(BaseModel):
    """The product's price."""
    model_config = ConfigDict(extra="ignore")
    amount: float = Field(gt=0, le=1_000_000)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    period: str = Field(pattern=r"^(one_time|monthly|yearly)$")


class Product(BaseModel):
    """The product being tested."""
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=80)
    category: str = Field(min_length=1, max_length=80)
    sells: str = Field(pattern=r"^(b2b|b2c)$")
    price: Price


class MarketRef(BaseModel):
    """One market to compare (country, state or city)."""
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    name: str = Field(min_length=1, max_length=80)
    kind: str = Field(pattern=r"^(country|state|city)$")
    country_code: str = Field(alias="countryCode", pattern=r"^[A-Z]{2}$")


class MarketInputs(BaseModel):
    """The Market test's inputs: the product and 2 to 10 markets."""
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    product: Product
    markets: list[MarketRef] = Field(min_length=2, max_length=10)
    horizon_months: int = Field(default=24, alias="horizonMonths")


class MarketPlan(RunPlanInputs):
    """The run plan with the Market test's inputs."""
    def market_inputs(self) -> MarketInputs:
        return MarketInputs.model_validate(self.inputs)


@dataclass
class Panel:
    """One market's participants and what they've said so far."""
    name: str
    ref: MarketRef
    figures: Optional[MarketFigures]
    personas: list[Persona]
    views: dict[str, View] = field(default_factory=dict)
    probability: dict[str, float] = field(default_factory=dict)


@dataclass
class Dynamics:
    """What the engine's population model returns for one market."""
    adoption: list[float]  # percent of the population adopted at months 0, 3, 6... horizon
    assumptions: dict = field(default_factory=dict)
    sensitivity: dict = field(default_factory=dict)


@dataclass
class MarketHooks:
    """What each engine plugs into the shared market protocol: its adoption model and its label."""
    adoption: Callable[[Panel, MarketPlan, int, random.Random], Dynamics]
    engine_label: str = "engine"


def group_name(m: MarketRef, all_markets: list[MarketRef]) -> str:
    """A market's group name, with the country added when two markets share a name."""
    same = [x for x in all_markets if x.name.lower() == m.name.lower()]
    return f"{m.name} ({m.country_code})" if len(same) > 1 else m.name


def run_market(plan: MarketPlan, ctx, chat: Chat, hooks: MarketHooks, seed: int = 11) -> dict:
    """The Market protocol: independent views, adoption over time, rethinks, critic, interviews, then synthesis from participants' own answers."""
    started = time.time()
    mi = plan.market_inputs()
    horizon = mi.horizon_months if mi.horizon_months in (12, 24, 36) else 24
    years = horizon // 12
    known = plan.evidence_refs()
    rng = random.Random(seed)
    tr = Transcript(known)
    figures = {f.country_code: f for f in (plan.market.markets if plan.market else [])}
    figs_by_name = {f.name.lower(): f for f in (plan.market.markets if plan.market else [])}
    panels: list[Panel] = []
    for m in mi.markets:
        g = group_name(m, mi.markets)
        ps = [p for p in plan.personas if p.segment == g]
        f = figs_by_name.get(m.name.lower()) or figures.get(m.country_code)
        panels.append(Panel(name=g, ref=m, figures=f, personas=ps))
    if not any(p.personas for p in panels):
        raise ValueError("no participants for any market")
    pr = mi.product.price
    price = f"{pr.amount:g} {pr.currency} {pr.period.replace('_', ' ')}"
    offer = (f"Product: {fence(mi.product.name + ' (' + mi.product.category + ')')}\nSold to: {'businesses' if mi.product.sells == 'b2b' else 'consumers'}. "
             f"Price: {price}.\nWhat the business says about it:\n{fence(plan.brief)}\n")

    def facts(p: Panel) -> str:
        if not p.figures or not p.figures.figures:
            return "No official figures were found for this market.\n"
        rows = "\n".join(f"- {x.label}: {x.value:g} {x.unit} ({x.year})" for x in p.figures.figures)
        return f"Official figures for {p.ref.country_code} ({p.figures.evidence_id or 'no ref'}):\n{rows}\n"

    def who(p: Persona, panel: Panel) -> str:
        return (f"You are a simulated person in {clean(panel.name, 80)} ({panel.ref.country_code}). About you:\n{fence(p.describe())}\n"
                "Stay realistic for your income, location and work. Be honest, including that you would not buy.")

    # 1. Stated views, alone.
    ctx.report_phase("individual_evaluation")
    i = 0
    for panel in panels:
        for p in panel.personas:
            if ctx.should_stop():
                break
            i += 1
            v = ask_json(chat, who(p, panel), offer + facts(panel) + "Nobody has talked to you about it. Would you buy it?", View, seed=seed + i)
            panel.views[p.key] = v
            panel.probability[p.key] = v.adopt_probability
            tr.add("individual_evaluation", p.key, v.reason, refs=v.cites)
        panel.personas = [p for p in panel.personas if p.key in panel.views]
    panels = [p for p in panels if p.personas]
    if len(panels) < 2:
        raise RuntimeError("the run was stopped before two markets had participants")
    stated = {p.name: dict(p.probability) for p in panels}

    # 2. Engine dynamics from the stated views (what the discussion rounds are shown), then 3. a discussion each year.
    ctx.report_phase("group_discussion")
    first = {panel.name: hooks.adoption(panel, plan, horizon, rng) for panel in panels}
    for year in range(1, years + 1):
        if ctx.should_stop():
            break
        ctx.report_phase("group_discussion")
        for panel in panels:
            curve = first[panel.name].adoption
            adopted = curve[min(len(curve) - 1, year * 4)]
            voices = [panel.views[k].reason for k in rng.sample(list(panel.views), min(3, len(panel.views)))]
            for j, p in enumerate(panel.personas):
                if ctx.should_stop():
                    break
                rt = ask_json(chat, who(p, panel), offer + facts(panel) +
                              f"It is now month {year * 12}. In the simulation about {adopted:.0f}% of people like you have bought it. "
                              f"Some of what people around you said:\n{fence(chr(10).join(clean(x, 300) for x in voices))}\n"
                              f"Your earlier view: {panel.probability[p.key]:.2f}. Update it only if this changes your mind.", Rethink, seed=seed + 1000 * year + j)
                panel.probability[p.key] = rt.adopt_probability
                tr.add("group_discussion", p.key, rt.says, round_=year)
    # Final dynamics from the views after discussion.
    dynamics: dict[str, Dynamics] = {panel.name: hooks.adoption(panel, plan, horizon, rng) for panel in panels}
    done_years = max(1, min(years, len({e.get("round") for e in tr.to_dict()["stages"][1]["entries"]}) or 1))

    # 4. Assessment per market, critic, interviews.
    ctx.report_phase("adversarial_review")
    assess: dict[str, Assessment] = {}
    for k, panel in enumerate(panels):
        barriers = [b for v in panel.views.values() for b in v.barriers][:12]
        assess[panel.name] = ask_json(chat, "You are a market-entry analyst. Judge only from what you are given; say when you are unsure.",
                                      offer + facts(panel) + f"Market: {clean(panel.name, 80)} ({panel.ref.kind}).\n"
                                      f"Barriers participants named:\n{fence(chr(10).join(barriers) or 'none')}\n"
                                      f"Simulated uptake after {horizon} months: {dynamics[panel.name].adoption[-1]:.1f}%.", Assessment, seed=seed + 40_000 + k)
    ranking = "\n".join(f"{p.name}: uptake {dynamics[p.name].adoption[-1]:.1f}%, mean stated likelihood {_mean(p.probability.values()):.2f}" for p in panels)
    critic = ask_json(chat, "You are a sceptical reviewer of a simulated market comparison. Challenge it honestly.",
                      offer + f"Simulated comparison:\n{ranking}\nWhat might be wrong with this ranking?", Critique, seed=seed + 50_000)
    tr.add("adversarial_review", "critic", critic.challenge)

    ctx.report_phase("interviews")
    questions = [clean(q, 300) for q in (plan.protocol.questions or ["What would make you buy it sooner?"])][:3]
    interviews: dict[str, list[dict]] = {}
    n_int = max(1, min(plan.protocol.interviews or 1, 12))
    order = [(panel, p) for panel in panels for p in sorted(panel.personas, key=lambda x: -abs(panel.probability[x.key] - stated[panel.name][x.key]))[:2]]
    for j, (panel, p) in enumerate(order[:n_int]):
        if ctx.should_stop():
            break
        for qi, q in enumerate(questions):
            a = ask_json(chat, who(p, panel), offer + f"Your current view: {panel.probability[p.key]:.2f}.\nAn interviewer asks:\n{fence(q)}", Answer, seed=seed + 60_000 + 10 * j + qi)
            interviews.setdefault(p.key, []).append({"question": q, "answer": clean(a.answer, 1500)})
            tr.add("interviews", p.key, a.answer)

    ctx.report_phase("synthesising")
    for panel in panels:
        tr.add("synthesising", "moderator", f"{panel.name}: simulated uptake {dynamics[panel.name].adoption[-1]:.1f}% after {horizon} months.")
    research = _assemble(plan, mi, panels, dynamics, assess, critic, interviews, stated, horizon, done_years)
    return {"research": research, "transcript": tr.to_dict(),
            "meta": meta("market", ctx.llm_model, sum(len(p.personas) for p in panels), done_years, started),
            "diagnostics": {"engine": hooks.engine_label,
                            "assumptions": {p.name: dynamics[p.name].assumptions for p in panels},
                            "sensitivity": {p.name: dynamics[p.name].sensitivity for p in panels}}}


def _mean(xs) -> float:
    xs = list(xs)
    return sum(xs) / len(xs) if xs else 0.0


def affordability_score(f: Optional[MarketFigures]) -> Optional[float]:
    """The app's affordability is the yearly price as a share of income per person: under 1% scores ~100, 20%+ scores 0."""
    if not f or f.affordability is None:
        return None
    return clamp(100 * (1 - min(1.0, f.affordability / 0.2)), 0, 100)


def internet_score(f: Optional[MarketFigures]) -> Optional[float]:
    """The share of people online in a market, from the app's own figures, or None when unknown."""
    if not f:
        return None
    for x in f.figures:
        if x.indicator == "IT.NET.USER.ZS":
            return clamp(x.value, 0, 100)
    return None


def _assemble(plan, mi, panels, dynamics, assess, critic, interviews, stated, horizon, years) -> dict:
    rows = []
    for panel in panels:
        a, f, d = assess[panel.name], panel.figures, dynamics[panel.name]
        purchasing = 100 * _mean(panel.probability.values())
        aff, net = affordability_score(f), internet_score(f)
        dims = {
            "purchasing": {"score": round(purchasing, 1), "basis": "simulation"},
            "affordability": {"score": round(aff, 1), "basis": "figure"} if aff is not None else {"score": round(purchasing, 1), "basis": "simulation"},
            "culturalFit": {"score": a.cultural_fit, "basis": "ai_judgement"},
            "techReadiness": {"score": round(net, 1), "basis": "figure"} if net is not None else {"score": 50, "basis": "ai_judgement"},
            "distribution": {"score": a.distribution, "basis": "ai_judgement"},
            "regulation": {"score": a.regulation, "basis": "ai_judgement"},
            "growth": {"score": a.growth, "basis": "ai_judgement"},
        }
        uptake = d.adoption[-1]
        score = round(clamp(0.4 * min(100, uptake * 2) + 0.6 * _mean(x["score"] for x in dims.values()), 0, 100), 1)
        reasons = [{"text": clean(a.reason, 400), "basis": "ai_judgement"},
                   {"text": clean(f"Simulated uptake reaches {uptake:.1f}% after {horizon} months under the stated assumptions.", 400), "basis": "simulation"}]
        if f and f.evidence_id and f.figures:
            x = f.figures[0]
            reasons.insert(0, {"text": clean(f"{x.label}: {x.value:g} {x.unit} ({x.year}).", 400), "basis": "figure", "evidenceId": f.evidence_id})
        barriers = themes([Mention(k, b) for k, v in panel.views.items() for b in v.barriers], len(panel.personas), limit=3)
        rows.append({"name": clean(panel.ref.name, 80), "kind": panel.ref.kind, "countryCode": panel.ref.country_code, "score": score,
                     "verdict": "enter_now" if score >= 60 else "enter_later" if score >= 40 else "avoid", "reasons": reasons[:6], "dimensions": dims,
                     "adoption": [{"month": 3 * q, "percent": round(clamp(v, 0, 100), 2)} for q, v in enumerate(d.adoption[: horizon // 3 + 1])][:13],
                     "entryStrategy": {"mode": a.entry_mode, "firstSteps": [clean(s, 200) for s in a.first_steps][:5],
                                       "channels": [clean(c, 80) for c in a.channels][:5], "pricingAdvice": clean(a.pricing_advice, 300)},
                     "prioritySegments": [{"segment": clean(b["label"], 120), "why": clean(f"The barrier participants raised most: {b['detail']}", 300)} for b in barriers][:3],
                     "localisation": [{"area": x.area, "need": clean(x.need, 300)} for x in a.localisation][:6],
                     "economicRisks": [{"risk": clean(x.risk, 200), "level": x.level, "basis": "ai_judgement"} for x in a.risks][:5],
                     "figures": [{"indicator": clean(x.indicator, 40), "label": clean(x.label, 80), "value": x.value, "unit": clean(x.unit, 40) or "-", "year": x.year,
                                  "evidenceId": f.evidence_id, "countryLevel": panel.ref.kind == "country"} for x in (f.figures if f and f.evidence_id else [])][:12],
                     "_panel": panel})
    rows.sort(key=lambda r: (-r["score"], r["name"]))
    for i, r in enumerate(rows):
        r["rank"] = i + 1
    panels_sorted = [r.pop("_panel") for r in rows]
    top, last = rows[0], rows[-1]
    all_views = [(p, k, v) for p in panels_sorted for k, v in p.views.items()]
    n = len(all_views)
    yearly = plan.market.yearly_usd if plan.market else None
    reactions = []
    for p in panels_sorted:
        for persona in p.personas:
            if len(reactions) >= 50:
                break
            v = p.views[persona.key]
            reactions.append({"personaId": persona.key, "summary": clean(persona.describe(), 400), "firstReaction": clean(v.reason, 600),
                              "finalStance": stance_from_intent(p.probability[persona.key]), "finalPosition": clean(f"Likelihood to buy within a year: {p.probability[persona.key]:.2f}.", 600),
                              "quote": clean(v.reason, 400), "objections": [clean(b, 200) for b in v.barriers][:8], "segment": clean(p.name, 120),
                              "initialStance": stance_from_intent(stated[p.name][persona.key]), **({"interview": interviews[persona.key][:12]} if persona.key in interviews else {})})
    aud = plan.audience
    buyer = None
    if mi.product.sells == "b2b" and aud.job_titles:
        buyer = {"industries": [clean(x, 80) for x in aud.industries][:10], "companySize": {"minEmployees": 1, "maxEmployees": None, "label": "Any size"},
                 "locations": [clean(r["name"], 80) for r in rows if r["verdict"] != "avoid"][:10] or [clean(top["name"], 80)],
                 "jobTitles": [clean(x, 80) for x in aud.job_titles][:15], "signals": []}
    seg = lambda r: {"segment": r["name"], "score": r["score"], "why": r["reasons"][0]["text"], "evidenceIds": [r["reasons"][0]["evidenceId"]] if r["reasons"][0].get("evidenceId") else [],  # noqa: E731
                     "basis": "evidence" if r["reasons"][0].get("evidenceId") else "simulated_opinion"}
    return {
        "verdict": one_sentence(f"In this simulated comparison {top['name']} ranks first with {top['score']:.0f} out of 100 and {last['name']} last with {last['score']:.0f}"),
        "confidence": {"level": "low" if n < 40 else "medium", "reasons": [clean(f"{n} simulated people across {len(rows)} markets; simulated uptake is a hypothesis under stated assumptions, not a sales forecast.", 300),
                                                                           clean(critic.challenge, 300)], "evidenceIds": [], "basis": "simulated_opinion"},
        "scores": [{"kind": "segment", "label": r["name"], "score": r["score"], "n": len(p.personas)} for r, p in zip(rows, panels_sorted)][:20],
        "personaReactions": reactions or [{"personaId": "P01", "summary": "-", "firstReaction": "-", "finalStance": "neutral", "finalPosition": "-", "quote": "-", "objections": []}],
        "themes": themes([Mention(k, v.reason) for p, k, v in all_views if p.probability[k] >= 0.5], n),
        "objections": themes([Mention(k, b, cites(v.cites, plan.evidence_refs())) for p, k, v in all_views for b in v.barriers], n,
                             known=plan.evidence_refs()),
        "segments": {"best": [seg(r) for r in rows[:2]], "worst": [seg(r) for r in rows[::-1][:2]]},
        "recommendations": [{"rank": i + 1, "change": clean(f"{r['name']}: {r['entryStrategy']['firstSteps'][0] if r['entryStrategy']['firstSteps'] else 'start with a small pilot'}", 300),
                             "why": clean(r["entryStrategy"]["pricingAdvice"], 600), "expectedImpact": "high" if i == 0 else "medium", "lever": "audience",
                             "evidenceIds": [], "basis": "simulated_opinion"} for i, r in enumerate([x for x in rows if x["verdict"] != "avoid"][:5] or rows[:1])],
        "opinionShift": shift([(0, "Before discussion", [stance_from_intent(stated[p.name][k]) for p in panels_sorted for k in p.views]),
                               (1, "After discussion", [stance_from_intent(p.probability[k]) for p in panels_sorted for k in p.views])]),
        "suggestedTests": [{"name": clean(f"Pilot in {top['name']}", 120), "method": "landing_page",
                            "hypothesis": clean(f"Real visitors in {top['name']} sign up at the tested price at a higher rate than in {last['name']}.", 400),
                            "successMetric": "Sign-up rate per market from the same ad spend", "effort": "medium"}],
        "buyerProfile": buyer,
        "evidence": evidence_list(plan),
        "findings": [{"dimension": "segment_fit", "subject": r["name"], "value": r["score"], "evidenceIds": []} for r in rows]
                    + [{"dimension": "price_acceptance", "subject": r["name"], "value": r["dimensions"]["purchasing"]["score"], "evidenceIds": []} for r in rows],
        "market": {"horizonMonths": horizon, "price": {"amount": mi.product.price.amount, "currency": mi.product.price.currency, "period": mi.product.price.period,
                                                       "yearlyUsd": yearly}, "markets": rows, "crossMarketNotes": [clean(x, 400) for x in critic.cross_market_notes][:3]},
    }
