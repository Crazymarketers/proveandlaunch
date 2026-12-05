# SPDX-License-Identifier: AGPL-3.0-only
"""MiroFish engine scenarios. The only file in this service that imports MiroFish engine code.

This file is part of the AGPL-3.0 MiroFish engine folder and is published with it.
"""
from __future__ import annotations

import os
import sys

from pydantic import BaseModel, Field

from engine_service import RunContext, ScenarioSpec
from engine_service.prompts import NOTICE, fence

BACKEND = os.environ.get("MIROFISH_BACKEND_DIR", "/app/upstream/backend")


class OntologyInputs(BaseModel):
    seed_text: str = Field(min_length=1, max_length=20000)
    goal: str = Field(min_length=1, max_length=500)


def ontology(inputs: OntologyInputs, ctx: RunContext) -> dict:
    """Seed text in, entity and relation types out. Needs only the LLM (no Zep)."""
    os.chdir(ctx.workdir)  # MiroFish's config looks for a .env upward from here; there is none
    if BACKEND not in sys.path:
        sys.path.insert(0, BACKEND)
    from app.services.ontology_generator import OntologyGenerator  # noqa: PLC0415
    from app.utils.llm_client import LLMClient  # noqa: PLC0415
    from app.utils.locale import set_locale  # noqa: PLC0415

    set_locale("en")
    ctx.report_phase("generating_ontology")
    client = LLMClient(api_key=ctx.llm_api_key, base_url=ctx.llm_base_url, model=ctx.llm_model)
    result = OntologyGenerator(llm_client=client).generate(
        document_texts=[fence(inputs.seed_text)],
        simulation_requirement=fence(inputs.goal),
        additional_context=NOTICE,
    )
    return {"entity_types": result.get("entity_types", []),
            "relation_types": result.get("edge_types", []),
            "summary": result.get("analysis_summary", "")}


def health_checks(settings) -> list[str]:
    return [] if settings.extra.get("ZEP_API_KEY") else ["zep_not_configured"]


SCENARIOS = {"ontology": ScenarioSpec(run=ontology, inputs=OntologyInputs)}
# The full social simulation ("simulate") needs Zep Cloud. It is not offered yet; see engines/README.md.
