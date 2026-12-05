# SPDX-License-Identifier: AGPL-3.0-only
"""The real thing: Graphiti on a real Neo4j, driven through the Zep-compatible client.

Needs a Neo4j 5.26+ (NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD); skipped otherwise. The LLM is a local fake server.
"""
from __future__ import annotations

import os
import time
import uuid
from typing import Optional

import pytest
from pydantic import Field

pytest.importorskip("graphiti_core")
if not os.environ.get("NEO4J_URI"):
    pytest.skip("NEO4J_URI not set", allow_module_level=True)

from zep_cloud import BatchAddItem, EntityEdgeSourceTarget, NotFoundError  # noqa: E402
from zep_cloud.external_clients.ontology import EdgeModel, EntityModel, EntityText  # noqa: E402

import fake_openai  # noqa: E402
from mirofish_memory import GraphitiZep  # noqa: E402
from mirofish_memory.graphiti_backend import GraphitiBackend  # noqa: E402


@pytest.fixture(scope="module")
def backend():
    server, url = fake_openai.start()
    b = GraphitiBackend(neo4j_uri=os.environ["NEO4J_URI"], neo4j_user=os.environ.get("NEO4J_USER", "neo4j"),
                        neo4j_password=os.environ["NEO4J_PASSWORD"], llm_base_url=url, llm_api_key="test",
                        llm_model="fake", embedding_model="fake-embed")
    yield b
    b.close()
    server.shutdown()


def test_telemetry_is_off(backend):
    assert os.environ["GRAPHITI_TELEMETRY_ENABLED"] == "false"


def test_build_search_and_delete_a_graph(backend):
    ns = "t_" + uuid.uuid4().hex[:8]
    c = GraphitiZep(backend, namespace=ns)
    other = GraphitiZep(backend, namespace="t_other")
    gid = "mirofish_" + uuid.uuid4().hex[:8]
    c.graph.create(graph_id=gid, name="Tea", description="test")

    class Company(EntityModel):
        """A business."""
        industry: Optional[EntityText] = Field(description="Its industry", default=None)

    class Supplies(EdgeModel):
        """One company supplies another."""

    c.graph.set_ontology(graph_ids=[gid], entities={"Company": Company},
                         edges={"SUPPLIES": (Supplies, [EntityEdgeSourceTarget(source="Company", target="Company")])})
    batch = c.batch.create(metadata={"graph_id": gid})
    details = c.batch.add(batch_id=batch.batch_id, items=[BatchAddItem(
        type="graph_episode", graph_id=gid, data="Acme Tea supplies tea to Office Co every week.", data_type="text",
        source_description="chunk")])
    c.batch.process(batch_id=batch.batch_id)
    deadline = time.time() + 120
    while c.batch.get(batch_id=batch.batch_id).status not in {"succeeded", "partial", "failed"}:
        assert time.time() < deadline, "batch did not finish"
        time.sleep(0.2)
    assert c.batch.get(batch_id=batch.batch_id).status == "succeeded", c.batch.list_items(batch_id=batch.batch_id)
    assert c.graph.episode.get(uuid_=details[0].episode_uuid).processed is True

    nodes = c.graph.node.with_raw_response.get_by_graph_id(gid, limit=100).data
    names = {n.name: n for n in nodes}
    assert {"Acme Tea", "Office Co"} <= set(names)
    assert "Company" in names["Acme Tea"].labels
    edges = c.graph.edge.with_raw_response.get_by_graph_id(gid, limit=100).data
    assert [(e.name, e.fact) for e in edges] == [("SUPPLIES", "Acme Tea supplies tea to Office Co")]
    assert edges[0].episodes == [details[0].episode_uuid]
    assert [e.uuid_ for e in c.graph.node.get_edges(node_uuid=names["Acme Tea"].uuid_)] == [edges[0].uuid_]

    hits = c.graph.search(graph_id=gid, query="who supplies tea", limit=5, scope="edges")
    assert hits.edges and hits.edges[0].uuid_ == edges[0].uuid_
    assert c.graph.search(graph_id=gid, query="Acme Tea", limit=5, scope="nodes").nodes

    # another tenant cannot see it, even with the right ids
    with pytest.raises(NotFoundError):
        other.graph.get(gid)
    with pytest.raises(NotFoundError):
        other.graph.node.get(uuid_=names["Acme Tea"].uuid_)

    ep = c.graph.add(graph_id=gid, type="text", data="Office Co renewed its contract.", source_description="a")
    assert ep.processed is True

    c.graph.delete(graph_id=gid)
    with pytest.raises(NotFoundError):
        c.graph.get(gid)
    assert backend.list_nodes(f"{ns}__{gid}", 100, None) == []
    assert backend.get_node(names["Acme Tea"].uuid_) is None


def test_sweep_deletes_only_old_graphs(backend):
    old, new = "t_sweep__old_" + uuid.uuid4().hex[:6], "t_sweep__new_" + uuid.uuid4().hex[:6]
    backend.create_graph(old, "old", "")
    backend.create_graph(new, "new", "")
    backend._call(backend._q("MATCH (g:MiroFishGraph {group_id: $gid}) SET g.created_at = '2020-01-01T00:00:00+00:00'",
                             gid=old))
    assert backend.sweep(3) >= 1
    assert backend.get_graph(old) is None and backend.get_graph(new) is not None
    backend.delete_graph(new)
