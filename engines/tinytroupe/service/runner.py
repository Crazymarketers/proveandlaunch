# SPDX-License-Identifier: Apache-2.0
"""TinyTroupe scenarios. The only file in this service that imports TinyTroupe."""
from __future__ import annotations

import os

from pydantic import BaseModel, Field

from engine_service import RunContext, ScenarioSpec
from engine_service.prompts import NOTICE, fence

CONFIG_TEMPLATE = """[OpenAI]
API_TYPE=openai
MODEL={model}
REASONING_MODEL={model}
EMBEDDING_MODEL={embedding}
MAX_COMPLETION_TOKENS=4000
TIMEOUT=120
MAX_ATTEMPTS=2
CACHE_API_CALLS=False
[Simulation]
PARALLEL_AGENT_GENERATION=False
PARALLEL_AGENT_ACTIONS=False
[Logging]
LOGLEVEL=ERROR
"""


class Persona(BaseModel):
    """One focus group persona as the app sends it."""
    name: str = Field(min_length=1, max_length=60)
    age: int | None = Field(default=None, ge=18, le=100)
    occupation: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=1000)


class FocusGroupInputs(BaseModel):
    """Inputs for the focus group scenario: the pitch, the question and the personas."""
    pitch: str = Field(min_length=1, max_length=4000)
    question: str = Field(min_length=1, max_length=500)
    personas: list[Persona] = Field(min_length=2, max_length=5)


def _prepare(ctx: RunContext) -> None:
    """Point TinyTroupe at the service's metering gateway before it is imported (it reads config at import)."""
    os.environ["OPENAI_API_KEY"] = ctx.llm_api_key
    os.environ["OPENAI_BASE_URL"] = ctx.llm_base_url
    # llama-index validates OpenAI embedding names; the gateway decides what actually answers.
    embedding = ctx.embedding_model if ctx.embedding_model.startswith("text-embedding-") else "text-embedding-3-small"
    (ctx.workdir / "config.ini").write_text(CONFIG_TEMPLATE.format(model=ctx.llm_model, embedding=embedding))
    os.chdir(ctx.workdir)


def focus_group(inputs: FocusGroupInputs, ctx: RunContext) -> dict:
    """Runs a TinyTroupe focus group on the pitch and returns each persona's answer."""
    _prepare(ctx)
    from tinytroupe.agent import TinyPerson  # noqa: PLC0415 (import after config is in place)

    ctx.report_phase("building_personas")
    people = []
    for p in inputs.personas:
        person = TinyPerson(p.name)
        if p.age is not None:
            person.define("age", p.age)
        if p.occupation:
            person.define("occupation", p.occupation)
        if p.description:
            person.define("background", p.description)
        people.append((p.name, person))

    answers = []
    prompt = (f"{NOTICE}\n\nHere is a product pitch:\n{fence(inputs.pitch)}\n\n"
              f"Question:\n{fence(inputs.question)}\n\nAnswer honestly, in your own voice, in a few sentences.")
    for i, (name, person) in enumerate(people):
        if ctx.should_stop():
            break
        ctx.report_phase(f"interviewing_{i + 1}_of_{len(people)}")
        person.listen_and_act(prompt)
        said = person.pop_actions_and_get_contents_for("TALK", False)
        answers.append({"persona": name, "answer": " ".join(str(s) for s in said).strip()})
        ctx.save_partial({"answers": list(answers)})
    return {"answers": answers}


SCENARIOS = {"focus_group": ScenarioSpec(run=focus_group, inputs=FocusGroupInputs)}

# The product scenarios live in scenarios/; the service offers them alongside the original one.
from scenarios.ad_test import SCENARIOS as _PRODUCT_SCENARIOS  # noqa: E402

SCENARIOS = {**SCENARIOS, **_PRODUCT_SCENARIOS}
