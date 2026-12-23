"""
The department head's planner as a LangGraph service (Run Stage 2, blueprint layer 1).

The app (products/run/agents/planner.ts) posts a hired agent's industry, result, skills and the trigger to POST /plan and
gets back proposed tasks. It never sends customer, patient or conversation data here, so this service needs no masking
and no BAA, and it keeps no state: the app's own database and queue hold every run, task and checkpoint (durable jobs
through our queue). Every task this proposes is still checked by the app's policy engine and autonomy engine before
anything happens, and the app checks this answer against the agent's own skills.

The graph (LangGraph StateGraph):  standing -> cadence -> tidy -> END
  standing: each skill's standing routine (find gaps, find overdue customers, sort the inbox, write the summary)
  cadence:  what the trigger adds (the weekly trigger asks reporting for a weekly scorecard)
  tidy:     one task per skill action, at most 50

Auth: Authorization: Bearer <ORCHESTRATOR_TOKEN>, compared in constant time. Without a token set the service refuses
every plan, so it can't run open by mistake. Bind it to 127.0.0.1 or put it behind a gateway.
"""

from __future__ import annotations

import hmac
import os
import re
from typing import Any, TypedDict

from fastapi import Depends, FastAPI, Header, HTTPException
from langgraph.graph import END, StateGraph
from pydantic import BaseModel, ConfigDict, Field, field_validator

KEY = re.compile(r"^[a-z][a-z0-9_]{1,39}$")
VERSION = re.compile(r"^\d+\.\d+\.\d+$")


class Skill(BaseModel):
    """One skill version the agent has, with its actions and standing routine."""

    model_config = ConfigDict(extra="forbid")
    key: str
    version: str
    actions: list[str] = Field(max_length=30)
    standing: str | None = None

    @field_validator("key")
    @classmethod
    def _key(cls, v: str) -> str:
        if not KEY.match(v):
            raise ValueError("bad skill key")
        return v

    @field_validator("version")
    @classmethod
    def _version(cls, v: str) -> str:
        if not VERSION.match(v):
            raise ValueError("bad version")
        return v


class PlanInput(BaseModel):
    """What the app sends: nothing personal."""

    model_config = ConfigDict(extra="forbid")
    trigger: str = Field(pattern=r"^[a-z][a-z0-9_]{1,39}$")
    industry: str = Field(min_length=1, max_length=60)
    result: str = Field(min_length=1, max_length=200)
    skills: list[Skill] = Field(min_length=1, max_length=30)


class Task(TypedDict):
    """One task in an agent's plan: the skill, the action and its input."""
    skill: str
    action: str
    input: dict[str, Any]
    confidence: float


class State(TypedDict):
    """The planner graph's state: the plan and its tasks."""
    plan: dict[str, Any]
    tasks: list[Task]


def standing(state: State) -> dict[str, Any]:
    """Each skill's standing routine, at full confidence (a fixed routine, not a judgement)."""
    tasks: list[Task] = []
    for s in state["plan"]["skills"]:
        if s["standing"] and s["standing"] in s["actions"]:
            tasks.append({"skill": s["key"], "action": s["standing"], "input": {}, "confidence": 1.0})
    return {"tasks": tasks}


def cadence(state: State) -> dict[str, Any]:
    """The weekly trigger asks reporting for the week's scorecard instead of the day's summary."""
    if state["plan"]["trigger"] != "weekly":
        return {}
    tasks = [
        {**t, "input": {"period": "week"}} if (t["skill"], t["action"]) == ("reporting", "daily_summary") else t
        for t in state["tasks"]
    ]
    return {"tasks": tasks}


def tidy(state: State) -> dict[str, Any]:
    """One task per skill action, at most 50."""
    seen: set[tuple[str, str]] = set()
    out: list[Task] = []
    for t in state["tasks"]:
        k = (t["skill"], t["action"])
        if k in seen:
            continue
        seen.add(k)
        out.append(t)
    return {"tasks": out[:50]}


def build_graph():
    """The compiled department-head graph."""
    g = StateGraph(State)
    g.add_node("standing", standing)
    g.add_node("cadence", cadence)
    g.add_node("tidy", tidy)
    g.set_entry_point("standing")
    g.add_edge("standing", "cadence")
    g.add_edge("cadence", "tidy")
    g.add_edge("tidy", END)
    return g.compile()


GRAPH = build_graph()
app = FastAPI(title="Department head planner", docs_url=None, redoc_url=None, openapi_url=None)


def require_token(authorization: str | None = Header(default=None)) -> None:
    """Refuses any call without the right bearer token, and every call when no token is configured."""
    want = os.environ.get("ORCHESTRATOR_TOKEN", "")
    auth = authorization or ""
    got = auth[7:] if auth.startswith("Bearer ") else ""
    if len(want) < 32 or not hmac.compare_digest(got.encode(), want.encode()):
        raise HTTPException(status_code=401, detail="Not allowed")


@app.get("/health")
def health() -> dict[str, str]:
    """For the console's check and the container health check."""
    return {"status": "ok", "langgraph": "1.2.25"}


@app.post("/plan", dependencies=[Depends(require_token)])
def plan(body: PlanInput) -> dict[str, list[Task]]:
    """Runs the graph for one agent and trigger."""
    out = GRAPH.invoke({"plan": body.model_dump(), "tasks": []})
    return {"tasks": out["tasks"]}
