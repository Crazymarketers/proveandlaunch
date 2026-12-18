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
    """Inputs for building the situation's knowledge graph: the seed text and the goal."""
    seed_text: str = Field(min_length=1, max_length=20000)
    goal: str = Field(min_length=1, max_length=500)


MAX_ENTITIES_OUT = 25
MAX_FACTS_OUT = 40


def _engine(ctx: RunContext) -> None:
    if _memory_ready():
        import mirofish_memory  # noqa: PLC0415

        # Before any MiroFish engine code: its AI-driven code and simulation subprocesses must not see this password.
        mirofish_memory.take_neo4j_password()
    os.chdir(ctx.workdir)  # MiroFish's config looks for a .env upward from here; there is none
    # MiroFish's package is called `app`, like this service's app.py: its backend must come first on the path,
    # even when an earlier in-process run left it further down.
    if sys.path[:1] != [BACKEND]:
        while BACKEND in sys.path:
            sys.path.remove(BACKEND)
        sys.path.insert(0, BACKEND)
    loaded = sys.modules.get("app")
    if loaded is not None and not hasattr(loaded, "__path__"):
        del sys.modules["app"]  # this service's app.py, not the MiroFish package
    from app.utils.locale import set_locale  # noqa: PLC0415

    set_locale("en")


def _ontology(inputs: OntologyInputs, ctx: RunContext) -> dict:
    from app.services.ontology_generator import OntologyGenerator  # noqa: PLC0415
    from app.utils.llm_client import LLMClient  # noqa: PLC0415

    ctx.report_phase("generating_ontology")
    client = LLMClient(api_key=ctx.llm_api_key, base_url=ctx.llm_base_url, model=ctx.llm_model)
    return OntologyGenerator(llm_client=client).generate(
        document_texts=[fence(inputs.seed_text)],
        simulation_requirement=fence(inputs.goal),
        additional_context=NOTICE,
    )


def ontology(inputs: OntologyInputs, ctx: RunContext) -> dict:
    """Seed text in, entity and relation types out. Needs only the LLM (no memory)."""
    _engine(ctx)
    result = _ontology(inputs, ctx)
    return {"entity_types": result.get("entity_types", []),
            "relation_types": result.get("edge_types", []),
            "summary": result.get("analysis_summary", "")}


def graph(inputs: OntologyInputs, ctx: RunContext) -> dict:
    """Seed text in, a knowledge graph out: the engine's own graph build, stored in our self-hosted memory.

    The graph only lives for the run. It is deleted before the run ends, whatever happens.
    """
    import mirofish_memory  # noqa: PLC0415

    _engine(ctx)
    result = _ontology(inputs, ctx)
    from app.config import Config  # noqa: PLC0415
    from app.services.graph_builder import GraphBuilderService  # noqa: PLC0415
    from app.services.text_processor import TextProcessor  # noqa: PLC0415

    Config.ZEP_API_KEY = "self-hosted"  # the engine insists on a value; our memory needs no Zep key
    with mirofish_memory.open_for_run(tenant_id=ctx.tenant_id, llm_base_url=ctx.llm_base_url,
                                      llm_api_key=ctx.llm_api_key, llm_model=ctx.llm_model,
                                      embedding_model=ctx.embedding_model):
        builder = GraphBuilderService(api_key="self-hosted")
        chunks = TextProcessor.split_text(inputs.seed_text, 500, 50)
        builder.validate_batch_chunks(chunks)
        ctx.report_phase("building_graph")
        graph_id = builder.create_graph("Research graph")
        try:
            builder.set_ontology(graph_id, result)
            submission = builder.add_text_batches(graph_id, chunks)
            builder._wait_for_batch(submission)
            ctx.report_phase("reading_graph")
            data = builder.get_graph_data(graph_id)
        finally:
            builder.delete_graph(graph_id)
    nodes, edges = data["nodes"], data["edges"]
    types = sorted({label for n in nodes for label in n["labels"] if label not in ("Entity", "Node")})
    return {
        "entity_types": result.get("entity_types", []),
        "relation_types": result.get("edge_types", []),
        "summary": result.get("analysis_summary", ""),
        "graph": {
            "chunks": len(chunks),
            "node_count": len(nodes),
            "edge_count": len(edges),
            "types_found": types,
            "entities": [{"name": n["name"], "types": [x for x in n["labels"] if x not in ("Entity", "Node")],
                          "summary": n["summary"][:500]} for n in nodes[:MAX_ENTITIES_OUT]],
            "facts": [{"relation": e["name"], "from": e["source_node_name"], "to": e["target_node_name"],
                       "fact": e["fact"][:500]} for e in edges[:MAX_FACTS_OUT]],
        },
    }


def _situation_graph(plan, ctx: RunContext) -> dict:
    """The MiroFish engine's own graph stage for a Reaction run: concepts and facts about the situation.

    With our self-hosted memory, the engine builds its knowledge graph from the announcement and seed documents and
    we pass on the facts it found. Without it, the engine's ontology step still names the kinds of actors and
    relations involved. Either way these are graph concepts, not participants: participants are the approved panel.
    """
    rx = plan.reaction()
    seed = plan.brief + "\n\n" + "\n\n".join(f"{d.get('title', '')}\n{d.get('text', '')}" for d in rx.seed_documents)
    goal = f"How will {', '.join(s.label for s in rx.stakeholders)} react to this {rx.announcement_type.replace('_', ' ')}?"
    inputs = OntologyInputs(seed_text=seed[:20000], goal=goal[:500])
    if _memory_ready():
        g = graph(inputs, ctx)
        facts = [f["fact"] for f in g["graph"]["facts"]] or [f"{e['name']}: {e['summary']}" for e in g["graph"]["entities"]]
        return {"facts": facts[:20], "graph": {"mode": "knowledge_graph", **{k: g["graph"][k] for k in ("node_count", "edge_count", "types_found")},
                                               "entities": g["graph"]["entities"][:25], "facts": g["graph"]["facts"][:40]}}
    o = ontology(inputs, ctx)
    facts = [f"{t.get('name', '')}: {t.get('description', '')}" for t in o.get("entity_types", []) if isinstance(t, dict)]
    return {"facts": facts[:20], "graph": {"mode": "ontology_only", "entity_types": o.get("entity_types", [])[:20],
                                           "relation_types": o.get("relation_types", [])[:20], "summary": o.get("summary", "")}}


def reaction(inputs, ctx: RunContext) -> dict:
    """The Reaction research model: the engine's graph stage, then the shared Reaction protocol."""
    from engine_service.research.llm import GatewayChat  # noqa: PLC0415
    from engine_service.research.reaction import ReactionHooks, run_reaction  # noqa: PLC0415

    return run_reaction(inputs, ctx, GatewayChat(ctx), ReactionHooks(context=lambda plan: _situation_graph(plan, ctx), engine_label="mirofish"))


def _memory_ready() -> bool:
    try:
        import mirofish_memory  # noqa: PLC0415
    except ImportError:
        return False
    return mirofish_memory.configured()


def health_checks(settings) -> list[str]:
    """Reports memory_not_configured until our own memory is set up, because Reaction must not run without it."""
    return [] if _memory_ready() else ["memory_not_configured"]


from engine_service.research.reaction import ReactionPlan  # noqa: E402

SCENARIOS = {"ontology": ScenarioSpec(run=ontology, inputs=OntologyInputs),
             "reaction": ScenarioSpec(run=reaction, inputs=ReactionPlan)}
if _memory_ready():
    SCENARIOS["graph"] = ScenarioSpec(run=graph, inputs=OntologyInputs)
# The full social simulation ("simulate") is not offered yet: it also needs the OASIS runtime's known
# vulnerabilities fixed first. See engines/README.md.
