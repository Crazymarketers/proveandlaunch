"""The ad_test protocol, independent of TinyTroupe so it can be tested with a fake.

1. Individual evaluation: every persona sees every ad on its own, in its own shuffled order (images shown as images),
   and fills in a fixed form; then names the ads it remembers, unprompted.
2. Group discussion: personas split into groups of `group_size`, mixed across segments, talk for `rounds` rounds,
   then each ranks the ads again and says whether its view moved.
3. Adversarial review: a sceptical reviewer attacks the top ads.
4. Interviews: the planned number of personas, spread across segments, answer the business's questions (or two
   default ones) about the leading ad.
5. Synthesis: scores per ad, per dimension and per segment; rewrites of the top 3; a shortlist of 2 to 3.

A partial result is saved after each stage, and the run stops early when the service says so (cancel or budget).
Output: the EngineAdResult document read by the app's mapping (modules/research/adapters/tinytroupe-map.ts), with a
`transcript` of every stage in the app's protocol format: speakers are persona keys (P01...), "critic" or "moderator".
"""
from __future__ import annotations

import json
import math
import random
from collections import Counter, defaultdict
from typing import Any, Protocol

from . import prompts as P
from .inputs import Ad, AdTestInputs

# Same as GOAL_WEIGHTS in modules/research/ad-test.ts (checked against tests/research/fixtures/goal-weights.json).
GOAL_WEIGHTS: dict[str, dict[str, float]] = {
    "clicks": {"attention": 0.35, "emotion": 0.2, "trust": 0.1, "intent": 0.15, "memorability": 0.1, "differentiation": 0.1},
    "sign_ups": {"attention": 0.2, "emotion": 0.15, "trust": 0.2, "intent": 0.25, "memorability": 0.1, "differentiation": 0.1},
    "purchases": {"attention": 0.1, "emotion": 0.1, "trust": 0.3, "intent": 0.35, "memorability": 0.05, "differentiation": 0.1},
}
DIMENSIONS = list(GOAL_WEIGHTS["clicks"])
PHASES = ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"]


class Agents(Protocol):
    """What the protocol needs from the simulation. driver.py implements it with TinyTroupe."""

    def make(self, record: dict) -> Any: ...
    def judge(self, agent: Any, ad_id: str, prompt: str, image_path: str | None) -> dict: ...
    def recall(self, agent: Any, ad_names: dict[str, str]) -> list[str]: ...
    def discuss(self, group: list[Any], prompt: str, rounds: int) -> list[dict]:
        """Runs the discussion; returns what was said: [{"round": 1.., "agent": <agent>, "text": str}]."""
        ...
    def rank(self, agent: Any, ad_ids: list[str]) -> dict: ...
    def review(self, ad_id: str, prompt: str) -> dict: ...
    def interview(self, agent: Any, question: str) -> str: ...
    def rewrite(self, ad_id: str, prompt: str) -> dict: ...


def overall_score(dims: dict[str, float], goal: str) -> float:
    """One ad's overall score: its dimension scores weighted for the business's goal (clicks, sign-ups or purchases)."""
    w = GOAL_WEIGHTS[goal]
    return round(sum(w[k] * max(0.0, min(100.0, float(dims[k]))) for k in w), 1)


def _num(v: Any, hi: float = 10.0) -> float:
    """A score from the model, clamped. NaN and infinity become 0: the engine service refuses non-strict JSON."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return 0.0
    return max(0.0, min(hi, f)) if math.isfinite(f) else 0.0


def _short(v: Any, n: int) -> str:
    s = " ".join(str(v or "").split())
    return s[:n]


def personas_from(inputs: AdTestInputs) -> list[dict]:
    """The approved focus group when the app sends one; otherwise plain personas from the audience (no LLM call)."""
    if inputs.personas:
        return [p.model_dump() for p in inputs.personas]
    titles = inputs.audience.job_titles or ["Decision maker"]
    segs = inputs.segments or ["All buyers"]
    return [
        {"key": f"P{i + 1:02d}", "label": titles[i % len(titles)], "role": titles[i % len(titles)], "segment": segs[i % len(segs)],
         "demographics": {}, "needs": [], "habits": [], "objections": [], "evidence_refs": []}
        for i in range(inputs.persona_count)
    ]


def interviewees(records: list[dict], n: int) -> list[dict]:
    """n personas, taken in turn from each segment, so every segment is heard before any is heard twice."""
    by_seg: dict[str, list[dict]] = defaultdict(list)
    for r in records:
        by_seg[r.get("segment") or ""].append(r)
    out: list[dict] = []
    pools = [list(v) for v in by_seg.values()]
    while len(out) < n and any(pools):
        for pool in pools:
            if pool and len(out) < n:
                out.append(pool.pop(0))
    return out


def split_groups(people: list[dict], size: int, seed: int) -> list[list[dict]]:
    """Groups of `size` (4 to 6), mixed across segments: deal people out round-robin from shuffled segment lists."""
    rnd = random.Random(seed)
    n = len(people)
    if n <= size:
        return [list(people)]
    count = max(1, round(n / size))
    while count > 1 and n / count < 4:
        count -= 1
    while n / count > 6:
        count += 1
    by_seg: dict[str, list[dict]] = defaultdict(list)
    for p in people:
        by_seg[p.get("segment") or ""].append(p)
    order: list[dict] = []
    pools = [rnd.sample(v, len(v)) for v in by_seg.values()]
    while any(pools):
        for pool in pools:
            if pool:
                order.append(pool.pop())
    groups: list[list[dict]] = [[] for _ in range(count)]
    for i, p in enumerate(order):
        groups[i % count].append(p)
    return groups


def _image_for(ad: Ad, ctx: Any) -> str | None:
    if ad.format != "image":
        return None
    for a in ctx.assets:
        if a.n == ad.asset:
            return str(a.path)
    raise ValueError(f"asset {ad.asset} for ad {ad.id} was not uploaded")


def run_ad_test(inputs: AdTestInputs, ctx: Any, agents: Agents, seed: int = 7) -> dict:
    """Runs the Ad test protocol with any Agents backend (real or fake) and returns the result, saving partial results as it goes."""
    rnd = random.Random(seed)
    ads = {a.id: a for a in inputs.ads}
    images = {a.id: _image_for(a, ctx) for a in inputs.ads}
    names = {a.id: a.name for a in inputs.ads}
    context = P.context_block(inputs.brief, inputs.brand, inputs.competitors, [(e.ref, e.title, e.snippet) for e in inputs.evidence])
    verb = P.GOAL_VERB[inputs.goal]
    records = personas_from(inputs)
    people = [(r, agents.make(r)) for r in records]
    known_refs = {e.ref for e in inputs.evidence}
    state: dict[str, Any] = {"judgements": defaultdict(list), "recall": Counter(), "ranks": {}, "reviews": {}, "interviews": [],
                             "transcript": {stage: [] for stage in PHASES}}

    def note(stage: str, who: str, text: str, round_: int | None = None, cites: list[str] | None = None) -> None:
        entries = state["transcript"][stage]
        if len(entries) >= 2000:
            return
        e: dict[str, Any] = {"speaker": who, "text": _short(text, 2000) or "(no answer)", "cites": [c for c in (cites or []) if c in known_refs][:10]}
        if round_ is not None:
            e["round"] = round_
        entries.append(e)

    def finish(partial: bool) -> dict:
        doc = synthesise(inputs, records, state, ads, agents if not partial else None, context)
        doc["partial"] = partial
        doc["llm_model"] = getattr(ctx, "llm_model", None) or "unknown"
        return doc

    def checkpoint() -> bool:
        ctx.save_partial(finish(True))
        return ctx.should_stop()

    # 1. Individual evaluation
    ctx.report_phase(PHASES[0])
    for rec, agent in people:
        for ad_id in rnd.sample(list(ads), len(ads)):
            image = images[ad_id]
            prompt = P.JUDGE.format(image_note=" (the image is attached)" if image else "", fenced=P.fence_ad(ads[ad_id]), context=context, goal_verb=verb)
            j = agents.judge(agent, ad_id, prompt, image)
            state["judgements"][ad_id].append({"persona": rec["key"], "segment": rec.get("segment") or "All buyers", **j})
            note(PHASES[0], rec["key"], f'{names[ad_id]}: {j.get("first_reaction", "")}', cites=rec.get("evidence_refs", [])[:3])
        labels = {i: names[i] for i in ads}
        for ad_id in agents.recall(agent, labels):
            if ad_id in ads:
                state["recall"][ad_id] += 1
    if checkpoint():
        return finish(True)

    # 2. Group discussion, then a final ranking from each persona
    ctx.report_phase(PHASES[1])
    fenced_all = "\n".join(P.fence_ad(a) for a in inputs.ads)
    by_key = dict((r["key"], a) for r, a in people)
    key_of = {id(a): r["key"] for r, a in people}
    for gi, group in enumerate(split_groups(records, inputs.group_size, seed)):
        for rd in range(1, inputs.rounds + 1):
            note(PHASES[1], "moderator", f"Group {gi + 1}, round {rd}: which ad would make you {verb}, and why?", rd)
        for said in agents.discuss([by_key[r["key"]] for r in group], P.DISCUSS.format(fenced=fenced_all), inputs.rounds):
            who = key_of.get(id(said.get("agent")))
            rd = int(said.get("round") or 1)
            if who and 1 <= rd <= inputs.rounds and said.get("text"):
                note(PHASES[1], who, said["text"], rd)
    for rec, agent in people:
        r = agents.rank(agent, list(ads))
        ranking = [i for i in r.get("ranking", []) if i in ads]
        state["ranks"][rec["key"]] = {**r, "ranking": ranking}
        # Each persona's position after the discussion, as the last round's closing word.
        note(PHASES[1], rec["key"], r.get("position", "") or "No final position.", inputs.rounds)
    if checkpoint():
        return finish(True)

    # 3. Adversarial review of the current top 3
    ctx.report_phase(PHASES[2])
    for ad_id in _ranked_ids(inputs, records, state)[:3]:
        rv = agents.review(ad_id, P.REVIEW.format(fenced=P.fence_ad(ads[ad_id]), context=context))
        state["reviews"][ad_id] = rv
        findings = rv.get("findings", [])[:4] or ["No serious weakness found."]
        for f in findings:
            note(PHASES[2], "critic", f'{names[ad_id]}: {f}')
    if checkpoint():
        return finish(True)

    # 4. Interviews: the planned number of personas, across segments, on the leading ad
    ctx.report_phase(PHASES[3])
    lead = _ranked_ids(inputs, records, state)[0]
    questions = list(inputs.questions) or [f'What would make you {verb} after seeing "{names[lead]}"?', "What would stop you?"]
    for rec in interviewees(records, inputs.interviews):
        agent = by_key[rec["key"]]
        for q in questions:
            asked = P.INTERVIEW.format(fenced=P.fence_ad(ads[lead]), question=P.fence(P.new_tag("q"), "Question", q))
            a = agents.interview(agent, asked)
            state["interviews"].append({"persona": rec["key"], "question": _short(q, 300), "answer": _short(a, 400)})
            note(PHASES[3], "moderator", q)
            note(PHASES[3], rec["key"], a)
    if checkpoint():
        return finish(True)

    # 5. Synthesis with rewrites
    ctx.report_phase(PHASES[4])
    note(PHASES[4], "moderator", f"Combined {len(records)} personas' scores into one ranking weighted for {inputs.goal.replace('_', '-')}, and rewrote the top ads.")
    return finish(False)


def _dims(inputs: AdTestInputs, records: list[dict], state: dict, ad_id: str, segment: str | None = None) -> dict[str, float]:
    js = [j for j in state["judgements"][ad_id] if segment is None or j["segment"] == segment]
    if not js:
        return {d: 0.0 for d in DIMENSIONS}
    avg = lambda key: sum(_num(j.get(key)) for j in js) / len(js) * 10  # noqa: E731
    total = len(records) or 1
    return {
        "attention": round(avg("stop_scrolling"), 1), "emotion": round(avg("emotion_strength"), 1), "trust": round(avg("trust"), 1),
        "intent": round(avg("intent"), 1), "differentiation": round(avg("differentiation"), 1),
        "memorability": round(min(100.0, state["recall"][ad_id] / total * 100), 1),
    }


def _ranked_ids(inputs: AdTestInputs, records: list[dict], state: dict) -> list[str]:
    ids = [a.id for a in inputs.ads]
    return sorted(ids, key=lambda i: (-overall_score(_dims(inputs, records, state, i), inputs.goal), i))


def _moved(state: dict, ad_id: str, ids: list[str]) -> str:
    """Up when the group round ranked it better than the individual round did, on average."""
    if not state["ranks"]:
        return "none"
    first = {i: k for k, i in enumerate(sorted(ids, key=lambda x: -sum(_num(j.get("intent")) for j in state["judgements"][x])))}
    after = [r["ranking"].index(ad_id) for r in state["ranks"].values() if ad_id in r["ranking"]]
    if not after:
        return "none"
    delta = first[ad_id] - sum(after) / len(after)
    return "up" if delta >= 0.5 else "down" if delta <= -0.5 else "none"


def _top(xs: list[str], n: int) -> list[str]:
    return [x for x, _ in Counter(_short(x, 200) for x in xs if x).most_common(n)]


def synthesise(inputs: AdTestInputs, records: list[dict], state: dict, ads: dict[str, Ad], agents: Agents | None, context: str) -> dict:
    """Builds the final result from every persona's reactions, the discussion, reviews and rewrites."""
    ids = list(ads)
    total = max(1, len(records))
    ranked = _ranked_ids(inputs, records, state)
    ad_rows = []
    for ad_id in ids:
        js = state["judgements"][ad_id]
        objections = [o for j in js for o in (j.get("objections") or [])]
        rejecting = sum(1 for j in js if j.get("reject") or j.get("objections"))
        ad_rows.append({
            "ad_id": ad_id, "dims": _dims(inputs, records, state, ad_id), "objection_rate": round(rejecting / max(1, len(js)), 2),
            "strengths": _top([j.get("strength", "") for j in js], 5), "weaknesses": _top([j.get("weakness", "") for j in js], 5),
            "objections": _top(objections, 5), "moved": _moved(state, ad_id, ids), "n": len(js),
        })
    segments = sorted({j["segment"] for js in state["judgements"].values() for j in js})
    seg_rows = [{"segment": s, "scores": {i: overall_score(_dims(inputs, records, state, i, s), inputs.goal) for i in ids}} for s in segments] if len(segments) > 1 else []

    all_objections = [o for js in state["judgements"].values() for j in js for o in (j.get("objections") or [])]
    counts = Counter(_short(o, 120) for o in all_objections if o)
    objections = [{"label": k, "detail": f"Raised {v} time{'s' if v != 1 else ''} across the ads.", "frequency": round(min(1.0, v / (total * len(ids))), 2),
                   "severity": "high" if v >= total * len(ids) * 0.3 else "medium" if v >= total * len(ids) * 0.1 else "low"} for k, v in counts.most_common(8)]

    rewrites: list[dict] = []
    if agents is not None:
        by_id = {r["ad_id"]: r for r in ad_rows}
        for ad_id in ranked[:3]:
            row = by_id[ad_id]
            weakest = min(DIMENSIONS, key=lambda d: row["dims"][d])
            rw = agents.rewrite(ad_id, P.REWRITE.format(fenced=P.fence_ad(ads[ad_id]), weakest=weakest, objections=", ".join(row["objections"][:3]) or "none", context=context))
            entry = {"of_ad_id": ad_id, **{k: _short(rw.get(k), n) for k, n in (("headline", 150), ("body", 1500), ("cta", 60), ("offer", 300), ("script", 4000)) if rw.get(k)},
                     "what_changed": [_short(x, 200) for x in (rw.get("what_changed") or ["Rewritten to fix its weakest point"])][:5]}
            if any(k in entry for k in ("headline", "body", "script")):
                rewrites.append(entry)

    metric = {"clicks": "Click-through rate", "sign_ups": "Sign-up rate", "purchases": "Purchase rate"}[inputs.goal]
    shortlist = [{"ad_id": ranked[0], "why": "Highest overall score in the simulation.", "hypothesis": f'"{ads[ranked[0]].name}" beats the other ads.', "success_metric": f"{metric} over 1,000 impressions"}]
    if rewrites:
        shortlist.append({"rewrite_of": rewrites[0]["of_ad_id"], "why": "Fixes the leader's weakest point, so the test shows whether that fix matters.",
                          "hypothesis": "The rewrite beats the original.", "success_metric": f"{metric} over 1,000 impressions"})
    if len(ranked) > 1:
        shortlist.append({"ad_id": ranked[1], "why": "A different angle from the leader, so the test teaches you something either way.",
                          "hypothesis": f'"{ads[ranked[1]].name}" wins with a different segment.', "success_metric": f"{metric} by segment"})

    personas = []
    for rec in records[:50]:
        mine = [j for js in state["judgements"].values() for j in js if j["persona"] == rec["key"]]
        rank = state["ranks"].get(rec["key"], {})
        stance = rank.get("stance") if rank.get("stance") in ("strong_yes", "yes", "neutral", "no", "strong_no") else "neutral"
        personas.append({
            "id": rec["key"], "segment": rec.get("segment"), "summary": _short(f'{rec.get("label") or rec["role"]}{", " + rec["segment"] if rec.get("segment") else ""}', 400),
            "first_reaction": _short(mine[0].get("first_reaction") if mine else "No reaction recorded.", 600) or "No reaction recorded.",
            "final_stance": stance, "final_position": _short(rank.get("position") or "Did not reach a final view.", 600),
            "quote": _short(rank.get("quote") or (mine[0].get("first_reaction") if mine else "") or "No quote recorded.", 400),
            "objections": _top([o for j in mine for o in (j.get("objections") or [])], 8),
        })

    return {
        "personas": personas, "ads": ad_rows, "segments": seg_rows, "themes": [], "objections": objections,
        "rewrites": rewrites, "shortlist": shortlist[:3],
        "adversarial": [{"ad_id": k, "findings": [_short(f, 200) for f in v.get("findings", [])[:4]]} for k, v in state["reviews"].items()],
        "interviews": state["interviews"],
        "transcript": {"stages": [{"stage": st, "entries": state["transcript"][st]} for st in PHASES]},
    }


def parse_json(text: str) -> dict:
    """The first JSON object in a model's answer, or {} if there is none."""
    s = text.find("{")
    while s != -1:
        depth = 0
        for i in range(s, len(text)):
            depth += {"{": 1, "}": -1}.get(text[i], 0)
            if depth == 0:
                try:
                    v = json.loads(text[s:i + 1])
                    return v if isinstance(v, dict) else {}
                except json.JSONDecodeError:
                    break
        s = text.find("{", s + 1)
    return {}
