# SPDX-License-Identifier: Apache-2.0
"""AgentSociety (agentsociety2) scenarios. The only file in this service that imports agentsociety2."""
from __future__ import annotations

import asyncio
import json
import os
from datetime import datetime
from pathlib import Path

from pydantic import BaseModel, Field

from engine_service import RunContext, ScenarioSpec
from engine_service.prompts import NOTICE, fence

MODULE = "PublicGoodsEnv"
NAMES = ["Alice", "Bob", "Chen", "Dana", "Eli", "Fay", "Gus", "Hana"]
ENDOWMENT = 20
MULTIPLIER = 1.6


class PublicGoodsInputs(BaseModel):
    """Inputs for the public goods smoke scenario: how many agents and rounds."""
    agents: int = Field(default=2, ge=2, le=8)
    rounds: int = Field(default=2, ge=1, le=5)
    framing: str = Field(default="", max_length=2000)


def _prepare(ctx: RunContext) -> None:
    """agentsociety2 reads its LLM settings from the environment at import: point them at the gateway."""
    os.environ.update({
        "AGENTSOCIETY_LLM_API_KEY": ctx.llm_api_key, "AGENTSOCIETY_LLM_API_BASE": ctx.llm_base_url,
        "AGENTSOCIETY_LLM_MODEL": ctx.llm_model,
        "AGENTSOCIETY_CODER_LLM_API_KEY": ctx.llm_api_key, "AGENTSOCIETY_CODER_LLM_API_BASE": ctx.llm_base_url,
        "AGENTSOCIETY_CODER_LLM_MODEL": ctx.llm_model,
        "AGENTSOCIETY_EMBEDDING_API_KEY": ctx.llm_api_key, "AGENTSOCIETY_EMBEDDING_API_BASE": ctx.llm_base_url,
        "AGENTSOCIETY_HOME_DIR": str(ctx.workdir / "home"),
        "MEM0_TELEMETRY": "False", "ANONYMIZED_TELEMETRY": "False",
    })
    os.chdir(ctx.workdir)


def _history(run_dir: Path) -> list:
    path = run_dir / "env" / MODULE / "state" / "ENV_STATE.json"
    return list(json.loads(path.read_text()).get("round_history") or []) if path.is_file() else []


def public_goods(inputs: PublicGoodsInputs, ctx: RunContext) -> dict:
    """Runs the AgentSociety public goods game, a small scenario that proves the engine and model key work end to end."""
    _prepare(ctx)
    from agentsociety2.env import create_env_router_proxy  # noqa: PLC0415
    from agentsociety2.society import AgentSociety  # noqa: PLC0415

    framing = f"{NOTICE}\nContext for this game:\n{fence(inputs.framing)}" if inputs.framing else ""
    run_dir = ctx.workdir / "run"
    specs = [{"id": i + 1,
              "profile": {"id": i + 1, "name": NAMES[i],
                          "personality": ("community-minded" if i % 2 == 0 else "self-interested")
                          + (f". {framing}" if framing else "")},
              "config": {"num_rounds": inputs.rounds, "num_agents": inputs.agents,
                         "initial_endowment": ENDOWMENT, "public_pool_multiplier": MULTIPLIER}}
             for i in range(inputs.agents)]

    async def play() -> list:
        ctx.report_phase("setting_up")
        router = await create_env_router_proxy(
            [MODULE], {MODULE: {"num_agents": inputs.agents, "initial_endowment": ENDOWMENT,
                                "public_pool_multiplier": MULTIPLIER}}, run_dir=run_dir)
        society = AgentSociety(agent_specs=specs, agent_class_name="PublicGoodsAgent", env_router=router,
                               start_t=datetime.now(), run_dir=run_dir, enable_replay=False)
        await society.init()
        try:
            for r in range(inputs.rounds):
                if ctx.should_stop():
                    break
                ctx.report_phase(f"round_{r + 1}_of_{inputs.rounds}")
                await society.step(tick=1)
                ctx.save_partial(_summarise(_history(run_dir)))
        finally:
            await society.close()
        return _history(run_dir)

    return _summarise(asyncio.run(play()))


def _summarise(history: list) -> dict:
    contributions = [h.get("contributions") for h in history]
    totals = [h.get("total_contribution") for h in history]
    return {"rounds": len(history), "contributions": contributions, "payoffs": [h.get("payoffs") for h in history],
            "summary": f"{len(history)} round(s) played; total contributions per round: {totals}"}


def market_entry(inputs, ctx: RunContext) -> dict:
    """The Market research model: the shared Market protocol with AgentSociety agents as the population."""
    from engine_service.research.llm import GatewayChat  # noqa: PLC0415
    from engine_service.research.market import MarketHooks, run_market  # noqa: PLC0415
    from scenarios.market_entry import agentsociety_adoption  # noqa: PLC0415

    _prepare(ctx)
    return run_market(inputs, ctx, GatewayChat(ctx), MarketHooks(adoption=agentsociety_adoption(ctx), engine_label="agentsociety"))


from engine_service.research.market import MarketPlan  # noqa: E402

SCENARIOS = {"public_goods": ScenarioSpec(run=public_goods, inputs=PublicGoodsInputs),
             "market_entry": ScenarioSpec(run=market_entry, inputs=MarketPlan)}
