# SPDX-License-Identifier: Apache-2.0
"""The Reaction research protocol, shared by the engines that can run it (MiroFish engine first; OASIS and Y Social
can plug in their own network).

What happens in a run, all of it real model calls through the run's gateway:

1. Context: the engine may add facts about the situation (the MiroFish engine builds its knowledge graph from the
   announcement and seed documents). These are graph concepts, kept apart from participants.
2. First reactions: every participant reacts alone (sentiment, words, concerns, what they'd do, whether they'd share).
3. Spread: participants follow each other on a seeded network (mostly within their own group). Each round, a
   participant sees what the people they follow posted last round and may change their view and post. Someone who
   sees nothing new keeps their view and isn't asked again (that's how spread works, and it saves tokens).
4. A critic challenges the outcome; competitors' likely moves come from the critic, only for named competitors.
5. Interviews with the most moved and most influential participants.
6. Messaging per group, from the moderator, grounded in that group's actual concerns.

Everything numeric in the result is computed from participant answers. The engine hook decides only the context
facts and the network; the protocol, the checks and the result shape are the same for every Reaction engine.
"""
from __future__ import annotations

import random
import time
from dataclasses import dataclass, field
from typing import Callable, Optional

from pydantic import BaseModel, ConfigDict, Field

from ..prompts import fence
from .assemble import Mention, Transcript, clamp, clean, concern_label, evidence_list, meta, one_sentence, shift, stance_from_sentiment, themes
from .llm import Chat, ask_json
from .plan import Persona, RunPlanInputs

KINDS = ("customers", "employees", "competitors", "media", "communities", "investors", "partners", "other")
DEFAULT_QUESTIONS = ("What would change your mind about this?", "What would you tell people you know about it?")


# ---------- The model's answers ----------

class FirstReaction(BaseModel):
    """A participant's first reaction, before seeing anyone else's."""
    model_config = ConfigDict(extra="ignore")
    sentiment: int = Field(ge=-100, le=100, description="-100 very negative, 0 neutral, 100 very positive")
    reaction: str = Field(min_length=1, max_length=600, description="your reaction in your own words, 1-3 sentences")
    concerns: list[str] = Field(default_factory=list, max_length=3)
    likely_action: str = Field(default="", max_length=200, description="what you would actually do next")
    share: bool = Field(description="would you post or tell others about it")
    cites: list[str] = Field(default_factory=list, max_length=5, description="evidence refs like E1 you relied on")


class RoundUpdate(BaseModel):
    """A participant's view after one spread round, and what they post (or stay quiet)."""
    model_config = ConfigDict(extra="ignore")
    sentiment: int = Field(ge=-100, le=100)
    post: str = Field(default="", max_length=400, description="what you say publicly this round, or empty to stay quiet")
    why: str = Field(default="", max_length=300, description="why your view moved, or didn't")
    concerns: list[str] = Field(default_factory=list, max_length=3)


class CompetitorMove(BaseModel):
    """A likely competitor move, only for competitors the business named."""
    model_config = ConfigDict(extra="ignore")
    competitor: str = Field(min_length=1, max_length=80)
    move: str = Field(min_length=1, max_length=300)
    likelihood: str = Field(pattern=r"^(low|medium|high)$")
    counter: str = Field(min_length=1, max_length=300)


class CriticReview(BaseModel):
    """The critic's challenge and overlooked risks (the adversarial review step)."""
    model_config = ConfigDict(extra="ignore")
    challenge: str = Field(min_length=1, max_length=1200, description="the strongest challenge to the emerging conclusion")
    overlooked_risks: list[str] = Field(default_factory=list, max_length=5)
    backlash_triggers: list[str] = Field(default_factory=list, max_length=5)
    early_warning_signs: list[str] = Field(default_factory=list, max_length=5)
    competitor_moves: list[CompetitorMove] = Field(default_factory=list, max_length=5)


class InterviewAnswer(BaseModel):
    """A participant's interview answer."""
    model_config = ConfigDict(extra="ignore")
    answer: str = Field(min_length=1, max_length=1500)


class GroupMessage(BaseModel):
    """Suggested messaging for one group, with why."""
    model_config = ConfigDict(extra="ignore")
    message: str = Field(min_length=1, max_length=400)
    why: str = Field(min_length=1, max_length=400)
    avoid: list[str] = Field(default_factory=list, max_length=5)


# ---------- Inputs (the model's own input shape, inside the run plan) ----------

class Stakeholder(BaseModel):
    """A group the announcement reaches (customers, media...) and how much it matters."""
    model_config = ConfigDict(extra="ignore")
    kind: str = Field(pattern="^(" + "|".join(KINDS) + ")$")
    label: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=400)
    weight: str = Field(default="medium", pattern=r"^(low|medium|high)$")


class ReactionInputs(BaseModel):
    """The Reaction test's inputs: the announcement, channels, stakeholders and rounds."""
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    announcement_type: str = Field(alias="announcementType", pattern=r"^(launch|price_rise|pr_campaign|crisis_statement|policy|other)$")
    channels: list[str] = Field(default_factory=lambda: ["social"], max_length=4)
    stakeholders: list[Stakeholder] = Field(min_length=1, max_length=6)
    seed_documents: list[dict] = Field(default_factory=list, alias="seedDocuments", max_length=5)
    competitors: list[dict] = Field(default_factory=list, max_length=5)
    questions: list[str] = Field(default_factory=list, max_length=8)
    rounds: int = Field(default=5, ge=1, le=10)


class ReactionPlan(RunPlanInputs):
    """The run plan with the Reaction test's inputs."""
    def reaction(self) -> ReactionInputs:
        return ReactionInputs.model_validate(self.inputs)


# ---------- Engine hooks ----------

Network = dict[str, list[str]]


def default_network(personas: list[Persona], weights: dict[str, float], rng: random.Random) -> Network:
    """Each participant follows up to 6 others: about 60% from their own group, the rest weighted by group weight."""
    by_group: dict[str, list[str]] = {}
    for p in personas:
        by_group.setdefault(p.segment, []).append(p.key)
    out: Network = {}
    for p in personas:
        k = min(6, len(personas) - 1)
        own = [x for x in by_group[p.segment] if x != p.key]
        others = [x.key for x in personas if x.segment != p.segment]
        follows: list[str] = rng.sample(own, min(len(own), round(k * 0.6)))
        pool = [x for x in others]
        while len(follows) < k and pool:
            w = [weights.get(next(q.segment for q in personas if q.key == x), 1.0) for x in pool]
            pick = rng.choices(pool, weights=w, k=1)[0]
            pool.remove(pick)
            follows.append(pick)
        while len(follows) < k and len(own) > len(follows):
            rest = [x for x in own if x not in follows]
            follows.append(rng.choice(rest))
        out[p.key] = follows
    return out


@dataclass
class ReactionHooks:
    """What an engine plugs in. ``context`` returns situation facts (graph concepts, never participants)."""
    context: Callable[[ReactionPlan], dict] = lambda plan: {"facts": []}
    network: Callable[[list[Persona], dict[str, float], random.Random], Network] = default_network
    engine_label: str = "engine"


@dataclass
class _State:
    sentiment: float
    words: str
    concerns: list[str] = field(default_factory=list)
    action: str = ""
    refs: list[str] = field(default_factory=list)
    history: list[float] = field(default_factory=list)
    posts: list[tuple[int, str]] = field(default_factory=list)


WEIGHT = {"low": 0.5, "medium": 1.0, "high": 2.0}


def run_reaction(plan: ReactionPlan, ctx, chat: Chat, hooks: ReactionHooks, seed: int = 7) -> dict:
    """The Reaction protocol: first reactions alone, spread rounds over a seeded network, critic, interviews, then synthesis."""
    started = time.time()
    rx = plan.reaction()
    personas = plan.personas
    rounds = rx.rounds
    known = plan.evidence_refs()
    rng = random.Random(seed)
    tr = Transcript(known)
    groups = {s.label: s for s in rx.stakeholders}
    group_of = {p.key: (p.segment if p.segment in groups else rx.stakeholders[0].label) for p in personas}
    events: list[dict] = []

    ctx.report_phase("building_personas")
    context = hooks.context(plan) or {"facts": []}
    facts = [clean(f, 300) for f in (context.get("facts") or [])][:20]
    announcement = fence(plan.brief)
    situation = (f"Kind of announcement: {rx.announcement_type.replace('_', ' ')}. Channels: {', '.join(rx.channels)}.\n"
                 f"The announcement:\n{announcement}\n")
    if rx.seed_documents:
        situation += "Background documents:\n" + fence("\n\n".join(clean(d.get("title", ""), 120) + ": " + str(d.get("text", ""))[:4000]
                                                               for d in rx.seed_documents)) + "\n"
    if facts:
        situation += "What is known about the situation (from the knowledge graph):\n" + fence("\n".join(facts)) + "\n"
    if plan.evidence:
        situation += "Evidence you may rely on (cite refs like E1):\n" + fence("\n".join(f"{e.ref}: {e.title}. {e.snippet}" for e in plan.evidence[:15])) + "\n"
    grounding = {g.segment: g for g in plan.grounding}

    def who(p: Persona) -> str:
        g = groups[group_of[p.key]]
        said = grounding.get(p.segment)
        real = ("\nThings real people in this group have said:\n" + fence("\n".join(x.text for x in said.phrases[:5]))) if said else ""
        return (f"You are one person in the stakeholder group \"{clean(g.label, 80)}\" ({g.kind}). "
                f"{clean(g.description, 400)}\nAbout you:\n{fence(p.describe())}{real}\n"
                "Stay in character. You are a simulated person in a research exercise; be honest, including negative views.")

    # 1. First reactions, alone.
    ctx.report_phase("individual_evaluation")
    state: dict[str, _State] = {}
    for i, p in enumerate(personas):
        if ctx.should_stop():
            break
        a = ask_json(chat, who(p), situation + "\nYou just heard about this, and nobody has discussed it with you yet. React.",
                     FirstReaction, seed=seed + i)
        st = _State(sentiment=a.sentiment, words=a.reaction, concerns=list(a.concerns), action=a.likely_action,
                    refs=[r for r in a.cites if r in known], history=[a.sentiment])
        if a.share:
            st.posts.append((0, a.reaction))
        state[p.key] = st
        tr.add("individual_evaluation", p.key, a.reaction, refs=st.refs)
    personas = [p for p in personas if p.key in state]
    if not personas:
        raise RuntimeError("the run was stopped before anyone reacted")

    weights = {g.label: WEIGHT[g.weight] for g in rx.stakeholders}
    net = hooks.network(personas, weights, rng)
    followers: dict[str, int] = {p.key: 0 for p in personas}
    for k, fs in net.items():
        for f in fs:
            if f in followers:
                followers[f] += 1
    volume = [round(100 * sum(1 for p in personas if state[p.key].posts) / len(personas))]
    events.append({"round": 0, "event": "Each person reacts alone, before talking to anyone.", "posts": sum(1 for p in personas if state[p.key].posts)})
    ctx.save_partial({"phase": "individual_evaluation", "events": events[-20:]})

    # 2. Spread, round by round.
    done_rounds = 0
    for r in range(1, rounds + 1):
        if ctx.should_stop():
            break
        ctx.report_phase("group_discussion")
        prev = {k: [t for (rr, t) in s.posts if rr == r - 1] for k, s in state.items()}
        posted = 0
        for i, p in enumerate(personas):
            st = state[p.key]
            seen = [(f, prev.get(f, [])) for f in net.get(p.key, [])]
            seen = [(f, t[-1]) for f, t in seen if t][:3]
            if not seen:
                st.history.append(st.sentiment)
                continue
            feed = "\n".join(f"- someone from \"{clean(group_of[f], 80)}\": {clean(t, 300)}" for f, t in seen)
            u = ask_json(chat, who(p), situation + f"\nYour view so far ({st.sentiment:+d} on -100..100): {clean(st.words, 400)}\n"
                         f"This round you saw these posts from people you follow:\n{fence(feed)}\n"
                         "Update your view if, and only if, they actually change your mind.", RoundUpdate, seed=seed + 1000 * r + i)
            st.sentiment, st.history = u.sentiment, st.history + [u.sentiment]
            if u.concerns:
                st.concerns = list(dict.fromkeys(st.concerns + u.concerns))[:5]
            if u.post.strip():
                st.posts.append((r, u.post))
                posted += 1
                tr.add("group_discussion", p.key, u.post, round_=r)
            if u.why.strip():
                st.words = u.why
        if not any(e.get("round") == r for e in tr.to_dict()["stages"][1]["entries"]):
            tr.add("group_discussion", "moderator", f"Round {r}: nobody posted anything new.", round_=r)
        done_rounds = r
        volume.append(round(100 * posted / len(personas)))
        top = _top_concern([state[p.key] for p in personas if any(rr == r for rr, _ in state[p.key].posts)])
        events.append({"round": r, "posts": posted, "event": f"Round {r}: {posted} people posted" + (f"; most talked about: {top}." if top else ".")})
        ctx.save_partial({"phase": "group_discussion", "events": events[-20:]})
    rounds = max(1, done_rounds)
    for st in state.values():
        st.history = (st.history + [st.sentiment] * (rounds + 1))[: rounds + 1]

    # Aggregates, all from participant answers.
    by_group: dict[str, list[Persona]] = {}
    for p in personas:
        by_group.setdefault(group_of[p.key], []).append(p)
    avg = lambda xs: sum(xs) / len(xs) if xs else 0.0  # noqa: E731
    end = avg([state[p.key].sentiment for p in personas])
    neg_share = sum(1 for p in personas if state[p.key].sentiment <= -15) / len(personas)
    outcome = (f"Average sentiment moved from {avg([state[p.key].history[0] for p in personas]):+.0f} to {end:+.0f}; "
               f"{round(neg_share * 100)}% end negative.")

    # 3. Critic.
    ctx.report_phase("adversarial_review")
    comps = [clean(c.get("name", ""), 80) for c in rx.competitors if c.get("name")]
    summary = "\n".join(f"{g}: average {avg([state[p.key].sentiment for p in ps]):+.0f}; concerns: "
                        f"{', '.join(sorted({concern_label(c) for p in ps for c in state[p.key].concerns})[:4]) or 'none'}"
                        for g, ps in by_group.items())
    critic = ask_json(chat, "You are a sceptical reviewer of a simulated reaction study. Challenge the conclusion honestly.",
                      situation + f"\nSimulated outcome:\n{outcome}\n{summary}\n" +
                      (f"Named competitors (only these): {fence(', '.join(comps))}\n" if comps else "There are no named competitors; return none.\n") +
                      "Say what the simulation may have got wrong, and what could set off a backlash.", CriticReview, seed=seed + 50_000)
    tr.add("adversarial_review", "critic", critic.challenge)
    for risk in critic.overlooked_risks[:3]:
        tr.add("adversarial_review", "critic", risk)

    # 4. Interviews: the most moved and the most followed.
    ctx.report_phase("interviews")
    moved = sorted(personas, key=lambda p: -abs(state[p.key].history[-1] - state[p.key].history[0]))
    loud = sorted(personas, key=lambda p: -followers[p.key])
    picks = list(dict.fromkeys([p.key for p in moved[:2]] + [p.key for p in loud[:2]] + [p.key for p in personas]))
    n_int = max(1, min(plan.protocol.interviews or 1, len(personas), 12))
    questions = [clean(q, 300) for q in (rx.questions or plan.protocol.questions or list(DEFAULT_QUESTIONS))][:4]
    interviews: dict[str, list[dict]] = {}
    pk = {p.key: p for p in personas}
    for j, key in enumerate(picks[:n_int]):
        if ctx.should_stop():
            break
        st = state[key]
        for q_i, q in enumerate(questions):
            a = ask_json(chat, who(pk[key]), situation + f"\nWhere you ended up ({st.sentiment:+.0f}): {clean(st.words, 400)}\n"
                         f"An interviewer asks:\n{fence(q)}", InterviewAnswer, seed=seed + 60_000 + 10 * j + q_i)
            interviews.setdefault(key, []).append({"question": q, "answer": clean(a.answer, 1500)})
            tr.add("interviews", key, a.answer)

    # 5. Messaging per group.
    ctx.report_phase("synthesising")
    messaging = []
    for gi, (g, ps) in enumerate(sorted(by_group.items(), key=lambda kv: avg([state[p.key].sentiment for p in kv[1]]))):
        concerns = [c for p in ps for c in state[p.key].concerns][:12]
        m = ask_json(chat, "You advise on communications. Base advice only on what this group actually said.",
                     situation + f"\nGroup: {clean(g, 80)}. Their concerns, in their words:\n{fence(chr(10).join(concerns) or 'none raised')}\n"
                     "Suggest the single message that best answers this group, why, and wording to avoid.", GroupMessage, seed=seed + 70_000 + gi)
        messaging.append((g, m))
        tr.add("synthesising", "moderator", f"{g}: {m.message}")

    research = _assemble(plan, rx, personas, state, group_of, by_group, followers, net, critic, messaging, interviews, volume, rounds, events, comps)
    answer = {"research": research, "transcript": tr.to_dict(),
              "meta": meta("reaction", ctx.llm_model, len(personas), rounds, started),
              "diagnostics": {"engine": hooks.engine_label, "graph": context.get("graph"), "events": events[-50:],
                              "network": {"participants": len(personas), "links": sum(len(v) for v in net.values())}}}
    return answer


def _top_concern(states: list[_State]) -> str:
    from collections import Counter
    c = Counter(concern_label(x) for s in states for x in s.concerns)
    return c.most_common(1)[0][0] if c else ""


def _shares(xs: list[float]) -> dict:
    n = max(1, len(xs))
    pos = sum(1 for x in xs if x >= 15) / n
    neg = sum(1 for x in xs if x <= -15) / n
    return {"positive": round(pos, 3), "neutral": round(1 - pos - neg, 3), "negative": round(neg, 3)}


def _risk(neg: float) -> str:
    return "critical" if neg >= 0.6 else "high" if neg >= 0.4 else "medium" if neg >= 0.2 else "low"


def _assemble(plan, rx, personas, state, group_of, by_group, followers, net, critic, messaging, interviews, volume, rounds, events, comps) -> dict:
    avg = lambda xs: sum(xs) / len(xs) if xs else 0.0  # noqa: E731
    n = len(personas)
    kinds = {s.label: s.kind for s in rx.stakeholders}
    ends = [state[p.key].sentiment for p in personas]
    neg = sum(1 for x in ends if x <= -15) / n
    risk = _risk(neg)

    groups = []
    for g, ps in by_group.items():
        xs = [state[p.key].sentiment for p in ps]
        concerns = themes([Mention(p.key, c) for p in ps for c in state[p.key].concerns], len(ps), limit=5)
        actions = list(dict.fromkeys(clean(state[p.key].action, 200) for p in ps if state[p.key].action.strip()))[:5]
        groups.append({"label": clean(g, 80), "kind": kinds.get(g, "other"),
                       "startSentiment": round(clamp(avg([state[p.key].history[0] for p in ps]), -100, 100), 1),
                       "endSentiment": round(clamp(avg(xs), -100, 100), 1), "shares": _shares(xs),
                       "summary": clean(f"{len(ps)} simulated people. " + (f"Main concern: {concerns[0]['label']}." if concerns else "No shared concern."), 600),
                       "topConcerns": [c["label"] for c in concerns][:5], "likelyActions": actions})
    timeline = []
    for r in range(rounds + 1):
        timeline.append({"round": r, "label": "First reactions" if r == 0 else f"Round {r}",
                         "sentiment": round(clamp(avg([state[p.key].history[r] for p in personas]), -100, 100), 1),
                         "groups": [{"group": clean(g, 80), "sentiment": round(clamp(avg([state[p.key].history[r] for p in ps]), -100, 100), 1)} for g, ps in by_group.items()][:6],
                         "volume": int(clamp(volume[r] if r < len(volume) else 0, 0, 100)),
                         "event": clean(next((e["event"] for e in events if e["round"] == r), ""), 300) or f"Round {r}."})

    # Narratives: what people posted, grouped by concern, with reach = share of participants who saw such a post.
    posts = [(p.key, rr, t) for p in personas for rr, t in state[p.key].posts]
    narratives = []
    labelled: dict[str, list[tuple[str, int, str]]] = {}
    for k, rr, t in posts:
        labelled.setdefault(concern_label(t), []).append((k, rr, t))
    reach_of = {}
    for label, ps in labelled.items():
        authors = {k for k, _, _ in ps}
        exposed = {k for k, fs in net.items() if any(f in authors for f in fs)} | authors
        reach_of[label] = len(exposed) / n
    for i, (label, ps) in enumerate(sorted(labelled.items(), key=lambda kv: -reach_of[kv[0]])[:8]):
        late = sum(1 for _, rr, _ in ps if rr == rounds)
        early = sum(1 for _, rr, _ in ps if rr == 0)
        first = min(ps, key=lambda x: x[1])
        narratives.append({"rank": i + 1, "label": clean(label, 120), "detail": clean(f"{len(ps)} post(s) by {len({k for k, _, _ in ps})} people.", 600),
                           "originGroup": clean(group_of[first[0]], 80), "reach": round(min(1.0, reach_of[label]), 3),
                           "sentiment": round(clamp(avg([state[k].sentiment for k, _, _ in ps]), -100, 100), 1),
                           "trend": "rising" if late > early else "fading" if late < early else "steady", "exampleQuote": clean(first[2], 400)})

    infl = sorted(personas, key=lambda p: (-followers[p.key], p.key))[:8]
    maxf = max(1, max(followers.values()))
    influencers = [{"rank": i + 1, "group": clean(group_of[p.key], 80), "role": clean(p.role, 200),
                    "influence": int(round(100 * followers[p.key] / maxf)),
                    "stance": "positive" if state[p.key].sentiment >= 15 else "negative" if state[p.key].sentiment <= -15 else "neutral",
                    "why": clean(f"Followed by {followers[p.key]} of {n} simulated people; posted {len(state[p.key].posts)} time(s).", 400)} for i, p in enumerate(infl)]

    allowed = {c.lower() for c in comps}
    competitor_responses = [{"competitor": clean(c.competitor, 80), "move": clean(c.move, 300), "likelihood": c.likelihood, "counter": clean(c.counter, 300)}
                            for c in critic.competitor_moves if c.competitor.lower() in allowed][:5]

    reactions = []
    for p in personas[:50]:
        st = state[p.key]
        reactions.append({"personaId": p.key, "summary": clean(p.describe(), 400), "firstReaction": clean(st.posts[0][1] if st.posts and st.posts[0][0] == 0 else st.words, 600) or "(no words)",
                          "finalStance": stance_from_sentiment(st.sentiment), "finalPosition": clean(st.words, 600) or "(no change)",
                          "quote": clean((st.posts[-1][1] if st.posts else st.words), 400) or "(quiet)",
                          "objections": [clean(c, 200) for c in st.concerns][:8], "segment": clean(group_of[p.key], 120),
                          "initialStance": stance_from_sentiment(st.history[0]),
                          **({"interview": interviews[p.key][:12]} if p.key in interviews else {})})

    mentions = [Mention(p.key, c, state[p.key].refs, weight=max(0.0, -state[p.key].sentiment) / 100) for p in personas for c in state[p.key].concerns]
    objections = themes(mentions, n)
    positives = themes([Mention(p.key, state[p.key].words, state[p.key].refs) for p in personas if state[p.key].sentiment >= 15], n)
    seg = sorted(groups, key=lambda g: -g["endSentiment"])
    score = lambda g: round(clamp((g["endSentiment"] + 100) / 2, 0, 100), 1)  # noqa: E731
    msg_rows = [{"rank": i + 1, "group": clean(g, 80), "message": clean(m.message, 400), "why": clean(m.why, 400), "avoid": [clean(a, 100) for a in m.avoid][:5]}
                for i, (g, m) in enumerate(messaging[:6])]
    worst = seg[-1]
    level = "low" if n < 30 or rounds < 3 else "medium"
    research = {
        "verdict": one_sentence(f"Simulated opinion ends {'negative' if avg(ends) < -15 else 'positive' if avg(ends) > 15 else 'mixed'} overall at {avg(ends):+.0f}, "
                                f"with {worst['label']} the least supportive group"),
        "confidence": {"level": level, "reasons": [clean(f"{n} simulated people over {rounds} round(s); these are synthetic research hypotheses, not real people's behaviour.", 300),
                                                    clean(critic.challenge, 300)], "evidenceIds": [], "basis": "simulated_opinion"},
        "scores": [{"kind": "segment", "label": clean(g["label"], 300), "score": score(g), "n": len(by_group[g["label"]]) if g["label"] in by_group else 0} for g in groups][:20],
        "personaReactions": reactions,
        "themes": positives[:8],
        "objections": objections[:8],
        "segments": {"best": [{"segment": g["label"], "score": score(g), "why": clean(g["summary"], 400), "evidenceIds": [], "basis": "simulated_opinion"} for g in seg[:2]],
                     "worst": [{"segment": g["label"], "score": score(g), "why": clean(g["summary"], 400), "evidenceIds": [], "basis": "simulated_opinion"} for g in seg[::-1][:2]]},
        "recommendations": [{"rank": i + 1, "change": clean(f"For {m['group']}: {m['message']}", 300), "why": m["why"], "expectedImpact": "medium" if i else "high",
                             "lever": "message", "proposal": m["message"], "evidenceIds": [], "basis": "simulated_opinion"} for i, m in enumerate(msg_rows)] or
                           [{"rank": 1, "change": "Test the announcement with a small real group first.", "why": "The simulation gave no message advice.", "expectedImpact": "medium", "evidenceIds": [], "basis": "simulated_opinion"}],
        "opinionShift": shift([(r, "First reactions" if r == 0 else f"Round {r}", [stance_from_sentiment(state[p.key].history[r]) for p in personas]) for r in range(rounds + 1)]),
        "suggestedTests": [{"name": clean(f"Message test with {worst['label']}", 120), "method": "survey",
                            "hypothesis": clean(f"Leading with \"{msg_rows[0]['message'] if msg_rows else 'the reasons for the change'}\" lowers the share of {worst['label']} who react negatively.", 400),
                            "successMetric": "Fewer negative replies than the current wording, in a real sample", "effort": "low"}],
        "buyerProfile": None,
        "evidence": evidence_list(plan),
        "findings": [{"dimension": "segment_fit", "subject": clean(g["label"], 300), "value": score(g), "evidenceIds": []} for g in groups][:30],
        "reaction": {
            "announcementType": rx.announcement_type, "riskLevel": risk,
            "riskReasons": [clean(f"{round(neg * 100)}% of simulated people end negative.", 300)] + [clean(x, 300) for x in critic.overlooked_risks][:4],
            "groups": groups[:6], "timeline": timeline, "narratives": narratives, "influencers": influencers,
            "backlash": {"level": risk, "triggers": [clean(x, 200) for x in critic.backlash_triggers][:5], "earlyWarningSigns": [clean(x, 200) for x in critic.early_warning_signs][:5]},
            "competitorResponses": competitor_responses, "messaging": msg_rows,
        },
    }
    return research
