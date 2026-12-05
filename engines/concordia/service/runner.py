# SPDX-License-Identifier: Apache-2.0
"""Concordia scenarios. The only file in this service that imports Concordia."""
from __future__ import annotations

import hashlib

import numpy as np
from pydantic import BaseModel, Field

from engine_service import RunContext, ScenarioSpec
from engine_service.prompts import NOTICE, fence

EMBED_DIM = 256


class BuyerConversationInputs(BaseModel):
    """Inputs for the buyer conversation scenario: the product, the buyer profile and how long they talk."""
    product: str = Field(min_length=1, max_length=4000)
    buyer_profile: str = Field(min_length=1, max_length=2000)
    turns: int = Field(default=4, ge=1, le=6)


class _Stop(Exception):
    pass


def hashed_embedder(text: str) -> np.ndarray:
    """Free, deterministic bag-of-words embedding for Concordia's memory (no model call, no download)."""
    vec = np.zeros(EMBED_DIM)
    for word in text.lower().split():
        vec[int(hashlib.blake2b(word.encode(), digest_size=4).hexdigest(), 16) % EMBED_DIM] += 1.0
    norm = np.linalg.norm(vec)
    return vec / norm if norm else np.ones(EMBED_DIM) / np.sqrt(EMBED_DIM)


def buyer_conversation(inputs: BuyerConversationInputs, ctx: RunContext) -> dict:
    """Runs a short Concordia conversation between a buyer persona and a seller and returns the transcript and the buyer's verdict."""
    import concordia.prefabs.entity as entity_prefabs  # noqa: PLC0415
    import concordia.prefabs.game_master as game_master_prefabs  # noqa: PLC0415
    from concordia.contrib.language_models.openai.gpt_model import GptLanguageModel  # noqa: PLC0415
    from concordia.prefabs.simulation import generic as simulation  # noqa: PLC0415
    from concordia.typing import prefab as prefab_lib  # noqa: PLC0415
    from concordia.utils import helper_functions  # noqa: PLC0415

    ctx.report_phase("setting_up")
    model = GptLanguageModel(ctx.llm_model, api_key=ctx.llm_api_key, api_base=ctx.llm_base_url)
    prefabs = {**helper_functions.get_package_classes(entity_prefabs),
               **helper_functions.get_package_classes(game_master_prefabs)}
    seller, buyer = "Seller", "Buyer"
    instances = [
        prefab_lib.InstanceConfig(prefab="conversational__Entity", role=prefab_lib.Role.ENTITY,
                                  params={"name": seller}),
        prefab_lib.InstanceConfig(prefab="conversational__Entity", role=prefab_lib.Role.ENTITY,
                                  params={"name": buyer}),
        prefab_lib.InstanceConfig(prefab="dialogic__GameMaster", role=prefab_lib.Role.GAME_MASTER,
                                  params={"name": "conversation rules", "next_game_master_name": "conversation rules",
                                          "acting_order": "fixed", "can_terminate_simulation": False}),
        prefab_lib.InstanceConfig(
            prefab="formative_memories_initializer__GameMaster", role=prefab_lib.Role.INITIALIZER,
            params={"name": "initial setup rules", "next_game_master_name": "conversation rules",
                    "shared_memories": [NOTICE],
                    "player_specific_memories": {
                        seller: ["Is selling this product and wants an honest answer:\n" + fence(inputs.product)],
                        buyer: ["Is a potential buyer with this background:\n" + fence(inputs.buyer_profile),
                                "Decides for themselves whether the product is worth it."],
                    }}),
    ]
    config = prefab_lib.Config(default_premise=f"{seller} pitches a product to {buyer}, who asks questions and "
                                                "decides whether to buy.",
                               default_max_steps=inputs.turns, prefabs=prefabs, instances=instances)
    sim = simulation.Simulation(config=config, model=model, embedder=hashed_embedder)

    transcript: list[dict] = []

    def on_step(step) -> None:
        if step.acting_entity and step.acting_entity != "(setup)" and step.action:
            transcript.append({"speaker": step.acting_entity, "text": str(step.action)})
            ctx.save_partial({"transcript": list(transcript)})
        ctx.report_phase(f"turn_{len(transcript)}_of_{inputs.turns}")
        if ctx.should_stop():
            raise _Stop()

    ctx.report_phase("conversation")
    try:
        sim.play(max_steps=inputs.turns, step_callback=on_step)
    except _Stop:
        pass
    return {"transcript": transcript}


SCENARIOS = {"buyer_conversation": ScenarioSpec(run=buyer_conversation, inputs=BuyerConversationInputs)}

# The product scenarios live in scenarios/; the service offers them alongside the original one.
from scenarios import SCENARIOS as _PRODUCT_SCENARIOS  # noqa: E402

SCENARIOS = {**SCENARIOS, **_PRODUCT_SCENARIOS}
