# SPDX-License-Identifier: AGPL-3.0-only
"""Graph storage on Graphiti (Apache-2.0) and a self-hosted Neo4j. Nothing here talks to any outside service
except the LLM and embedding endpoints it is given, which in the engine service are the run's own metering gateway.
"""
from __future__ import annotations

import os

# Graphiti sends anonymous usage telemetry unless told not to. Business data must stay on our own machines.
os.environ["GRAPHITI_TELEMETRY_ENABLED"] = "false"

import asyncio  # noqa: E402
import json  # noqa: E402
import threading  # noqa: E402
from datetime import datetime, timedelta, timezone  # noqa: E402
from typing import Any  # noqa: E402

from graphiti_core import Graphiti  # noqa: E402
from graphiti_core.cross_encoder.client import CrossEncoderClient  # noqa: E402
from graphiti_core.driver.neo4j_driver import Neo4jDriver  # noqa: E402
from graphiti_core.edges import EntityEdge  # noqa: E402
from graphiti_core.embedder.openai import OpenAIEmbedder, OpenAIEmbedderConfig  # noqa: E402
from graphiti_core.errors import GraphitiError  # noqa: E402
from graphiti_core.llm_client.config import LLMConfig  # noqa: E402
from graphiti_core.llm_client.openai_generic_client import OpenAIGenericClient  # noqa: E402
from graphiti_core.nodes import EntityNode, EpisodeType, EpisodicNode  # noqa: E402
from graphiti_core.search.search_config_recipes import EDGE_HYBRID_SEARCH_RRF, NODE_HYBRID_SEARCH_RRF  # noqa: E402
from graphiti_core.utils.maintenance.graph_data_operations import clear_data  # noqa: E402

from . import ontology as onto  # noqa: E402

META_LABEL = "MiroFishGraph"


class NoRerank(CrossEncoderClient):
    """Keeps the order search already chose. We only use the RRF recipes, which never call a cross encoder."""

    async def rank(self, query: str, passages: list[str]) -> list[tuple[str, float]]:
        return [(p, 1.0 / (i + 1)) for i, p in enumerate(passages)]


def _node(n: EntityNode) -> dict:
    return {"uuid": n.uuid, "group_id": n.group_id, "name": n.name, "labels": list(n.labels or []),
            "summary": n.summary or "", "attributes": dict(n.attributes or {}), "created_at": n.created_at}


def _edge(e: EntityEdge) -> dict:
    return {"uuid": e.uuid, "group_id": e.group_id, "name": e.name, "fact": e.fact,
            "source_node_uuid": e.source_node_uuid, "target_node_uuid": e.target_node_uuid,
            "created_at": e.created_at, "valid_at": e.valid_at, "invalid_at": e.invalid_at,
            "expired_at": e.expired_at, "episodes": list(e.episodes or []), "attributes": dict(e.attributes or {})}


class GraphitiBackend:
    """Sync facade over Graphiti. Graphiti is async; its coroutines run on one private event loop thread."""

    def __init__(self, *, neo4j_uri: str, neo4j_user: str, neo4j_password: str, llm_base_url: str,
                 llm_api_key: str, llm_model: str, embedding_model: str, graphiti: Graphiti | None = None):
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="memory-loop", daemon=True)
        self._thread.start()
        if graphiti is None:
            llm = OpenAIGenericClient(LLMConfig(api_key=llm_api_key, base_url=llm_base_url, model=llm_model,
                                                small_model=llm_model), max_tokens=4096)
            embedder = OpenAIEmbedder(OpenAIEmbedderConfig(api_key=llm_api_key, base_url=llm_base_url,
                                                           embedding_model=embedding_model))
            graphiti = Graphiti(graph_driver=Neo4jDriver(neo4j_uri, neo4j_user, neo4j_password), llm_client=llm,
                                embedder=embedder, cross_encoder=NoRerank())
        self._g = graphiti
        self._driver = graphiti.driver
        self._call(self._g.build_indices_and_constraints())

    def _call(self, coro, timeout: float = 600):
        return asyncio.run_coroutine_threadsafe(coro, self._loop).result(timeout)

    async def _q(self, cypher: str, **params):
        records, _, _ = await self._driver.execute_query(cypher, params=params)
        return records

    # graphs ----------------------------------------------------------------------------------------------------
    def create_graph(self, group_id: str, name: str, description: str) -> dict | None:
        rows = self._call(self._q(
            f"MERGE (g:{META_LABEL} {{group_id: $gid}}) "
            "ON CREATE SET g.name = $name, g.description = $desc, g.created_at = $now, g.ontology = null, g.new = true "
            "ON MATCH SET g.new = false RETURN g.new AS new, g.name AS name, g.description AS description, "
            "g.created_at AS created_at", gid=group_id, name=name, desc=description,
            now=datetime.now(timezone.utc).isoformat()))
        row = rows[0]
        return None if not row["new"] else {"name": row["name"], "description": row["description"],
                                            "created_at": row["created_at"], "ontology": None}

    def get_graph(self, group_id: str) -> dict | None:
        rows = self._call(self._q(f"MATCH (g:{META_LABEL} {{group_id: $gid}}) RETURN g", gid=group_id))
        if not rows:
            return None
        g = rows[0]["g"]
        return {"name": g.get("name"), "description": g.get("description"), "created_at": g.get("created_at"),
                "ontology": json.loads(g["ontology"]) if g.get("ontology") else None}

    def delete_graph(self, group_id: str) -> bool:
        if self.get_graph(group_id) is None:
            return False
        self._call(clear_data(self._driver, group_ids=[group_id]))
        self._call(self._q(f"MATCH (g:{META_LABEL} {{group_id: $gid}}) DETACH DELETE g", gid=group_id))
        return True

    def sweep(self, older_than_hours: int) -> int:
        """Delete every graph created more than older_than_hours ago. Returns how many were deleted."""
        cutoff = (datetime.now(timezone.utc) - timedelta(hours=older_than_hours)).isoformat()
        rows = self._call(self._q(f"MATCH (g:{META_LABEL}) WHERE g.created_at < $cutoff RETURN g.group_id AS gid",
                                  cutoff=cutoff))
        for row in rows:
            self.delete_graph(row["gid"])
        return len(rows)

    def set_ontology(self, group_id: str, ontology: dict) -> None:
        self._call(self._q(f"MATCH (g:{META_LABEL} {{group_id: $gid}}) SET g.ontology = $o", gid=group_id,
                           o=json.dumps(ontology)))

    # episodes --------------------------------------------------------------------------------------------------
    def add_episode(self, group_id: str, uuid: str, body: str, source_description: str, reference_time: datetime,
                    ontology: dict | None) -> None:
        # Graphiti only accepts our own episode id for an episode it already stores, so save the episode first.
        # The engine needs that id before processing starts, to follow progress the way it does with Zep.
        episode = EpisodicNode(uuid=uuid, name=f"chunk-{uuid[:8]}", group_id=group_id, source=EpisodeType.text,
                               source_description=source_description or "text", content=body,
                               created_at=datetime.now(timezone.utc), valid_at=reference_time, labels=[])
        self._call(episode.save(self._driver))
        self._call(self._g.add_episode(name=f"chunk-{uuid[:8]}", episode_body=body,
                                       source_description=source_description or "text",
                                       reference_time=reference_time, source=EpisodeType.text, group_id=group_id,
                                       uuid=uuid, **onto.to_graphiti(ontology)))

    def get_episode(self, uuid: str) -> dict | None:
        try:
            e = self._call(EpisodicNode.get_by_uuid(self._driver, uuid))
        except GraphitiError:
            return None
        return {"uuid": e.uuid, "group_id": e.group_id, "content": e.content, "created_at": e.valid_at,
                "source_description": e.source_description}

    # nodes and edges -------------------------------------------------------------------------------------------
    def get_node(self, uuid: str) -> dict | None:
        try:
            return _node(self._call(EntityNode.get_by_uuid(self._driver, uuid)))
        except GraphitiError:
            return None

    def node_edges(self, uuid: str) -> list[dict]:
        try:
            return [_edge(e) for e in self._call(EntityEdge.get_by_node_uuid(self._driver, uuid))]
        except GraphitiError:
            return []

    def list_nodes(self, group_id: str, limit: int, cursor: str | None) -> list[dict]:
        try:
            rows = self._call(EntityNode.get_by_group_ids(self._driver, [group_id], limit=limit, uuid_cursor=cursor))
        except GraphitiError:
            return []
        return [_node(n) for n in rows]

    def list_edges(self, group_id: str, limit: int, cursor: str | None) -> list[dict]:
        try:
            rows = self._call(EntityEdge.get_by_group_ids(self._driver, [group_id], limit=limit, uuid_cursor=cursor))
        except GraphitiError:
            return []
        return [_edge(e) for e in rows]

    def search(self, group_id: str, query: str, limit: int, scope: str) -> list[dict]:
        recipe = EDGE_HYBRID_SEARCH_RRF if scope == "edges" else NODE_HYBRID_SEARCH_RRF
        results = self._call(self._g.search_(query, config=recipe.model_copy(update={"limit": limit}),
                                             group_ids=[group_id]))
        return [_edge(e) for e in results.edges] if scope == "edges" else [_node(n) for n in results.nodes]

    def close(self) -> None:
        try:
            self._call(self._g.close(), timeout=30)
        finally:
            self._loop.call_soon_threadsafe(self._loop.stop)
            self._thread.join(5)
