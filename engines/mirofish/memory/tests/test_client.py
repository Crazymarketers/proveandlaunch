# SPDX-License-Identifier: AGPL-3.0-only
"""The Zep-compatible client, driven the way the MiroFish engine drives Zep Cloud."""
from __future__ import annotations

import time
from datetime import datetime, timezone
from typing import Optional

import pytest
from pydantic import Field
from zep_cloud import BadRequestError, BatchAddItem, EntityEdgeSourceTarget, NotFoundError
from zep_cloud.external_clients.ontology import EdgeModel, EntityModel, EntityText

from fake_backend import FakeBackend
from mirofish_memory import GraphitiZep

NS = "t_tenant1"


def make(backend=None, namespace=NS):
    backend = backend or FakeBackend()
    return GraphitiZep(backend, namespace=namespace), backend


def wait_terminal(client, batch_id, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        s = client.batch.get(batch_id=batch_id)
        if s.status in {"succeeded", "partial", "failed"}:
            return s
        time.sleep(0.02)
    raise AssertionError("batch never finished")


def items(graph_id, texts):
    return [BatchAddItem(type="graph_episode", graph_id=graph_id, data=t, data_type="text",
                         source_description="chunk", metadata={"chunk_index": i}) for i, t in enumerate(texts)]


def test_graph_create_get_delete():
    c, b = make()
    c.graph.create(graph_id="mirofish_abc", name="Demo", description="d")
    g = c.graph.get("mirofish_abc")
    assert (g.graph_id, g.name, g.description) == ("mirofish_abc", "Demo", "d")
    assert f"{NS}__mirofish_abc" in b.graphs  # stored under the tenant's namespace
    with pytest.raises(BadRequestError):
        c.graph.create(graph_id="mirofish_abc", name="again")
    c.graph.delete(graph_id="mirofish_abc")
    with pytest.raises(NotFoundError):
        c.graph.get("mirofish_abc")
    with pytest.raises(NotFoundError):
        c.graph.delete(graph_id="mirofish_abc")


@pytest.mark.parametrize("bad", ["", "a b", "x" * 101, "../etc", "a;b"])
def test_graph_id_is_validated(bad):
    c, _ = make()
    with pytest.raises(BadRequestError):
        c.graph.create(graph_id=bad, name="n")


def test_namespaces_isolate_tenants():
    b = FakeBackend()
    one, _ = make(b, "t_one")
    two, _ = make(b, "t_two")
    one.graph.create(graph_id="g1", name="n")
    with pytest.raises(NotFoundError):
        two.graph.get("g1")
    b.nodes["n1"] = {"uuid": "n1", "group_id": "t_one__g1", "name": "Acme", "labels": ["Entity"], "summary": "",
                     "attributes": {}, "created_at": datetime.now(timezone.utc)}
    assert one.graph.node.get(uuid_="n1").name == "Acme"
    with pytest.raises(NotFoundError):
        two.graph.node.get(uuid_="n1")


def test_set_ontology_converts_zep_models():
    c, b = make()
    c.graph.create(graph_id="g", name="n")

    class Company(EntityModel):
        """A business."""
        industry: Optional[EntityText] = Field(description="Its industry", default=None)
        name: Optional[EntityText] = Field(description="clashes with a built-in field", default=None)

    class WorksFor(EdgeModel):
        """Employment."""
        role: Optional[str] = Field(description="Job title", default=None)

    c.graph.set_ontology(graph_ids=["g"], entities={"Company": Company},
                         edges={"WORKS_FOR": (WorksFor, [EntityEdgeSourceTarget(source="Person", target="Company")])})
    onto = b.graphs[f"{NS}__g"]["ontology"]
    assert onto["entities"]["Company"]["description"] == "A business."
    assert onto["entities"]["Company"]["fields"]["industry"] == {"type": "Text", "description": "Its industry"}
    assert "name" not in onto["entities"]["Company"]["fields"]
    assert "entity_name" in onto["entities"]["Company"]["fields"]
    assert onto["edges"]["WORKS_FOR"]["source_targets"] == [["Person", "Company"]]
    assert onto["edges"]["WORKS_FOR"]["fields"]["role"]["description"] == "Job title"


def test_set_ontology_unknown_graph():
    c, _ = make()
    with pytest.raises(NotFoundError):
        c.graph.set_ontology(graph_ids=["nope"], entities={}, edges=None)


def test_batch_lifecycle_in_order():
    c, b = make()
    c.graph.create(graph_id="g", name="n")
    batch = c.batch.create(metadata={"mirofish_operation_id": "op", "graph_id": "g", "chunk_count": 3})
    assert c.batch.get(batch_id=batch.batch_id).status == "draft"
    details = c.batch.add(batch_id=batch.batch_id, items=items("g", ["a", "b", "c"]))
    assert [d.sequence_index for d in details] == [0, 1, 2]
    assert all(d.episode_uuid for d in details)
    b.release.clear()
    c.batch.process(batch_id=batch.batch_id)
    assert c.graph.episode.get(uuid_=details[0].episode_uuid).processed is False
    b.release.set()
    summary = wait_terminal(c, batch.batch_id)
    assert summary.status == "succeeded"
    assert summary.progress.succeeded_items == 3 and summary.progress.percent_complete == 100
    assert [a["body"] for a in b.added] == ["a", "b", "c"]
    listed = c.batch.list_items(batch_id=batch.batch_id, limit=2, cursor=None)
    assert len(listed.items) == 2 and listed.next_cursor == 2
    rest = c.batch.list_items(batch_id=batch.batch_id, limit=2, cursor=listed.next_cursor)
    assert len(rest.items) == 1 and rest.next_cursor is None
    item = rest.items[0]
    assert item.status == "succeeded" and item.source_uuid == item.episode_uuid
    ep = c.graph.episode.get(uuid_=details[0].episode_uuid)
    assert ep.processed is True and ep.content == "a" and ep.metadata == {"chunk_index": 0}


def test_batch_partial_failure_is_reported_without_content():
    c, b = make(FakeBackend(fail_on="boom"))
    c.graph.create(graph_id="g", name="n")
    batch = c.batch.create(metadata={})
    c.batch.add(batch_id=batch.batch_id, items=items("g", ["fine", "boom secret text"]))
    c.batch.process(batch_id=batch.batch_id)
    summary = wait_terminal(c, batch.batch_id)
    assert summary.status == "partial"
    failed = [i for i in c.batch.list_items(batch_id=batch.batch_id).items if i.status == "failed"]
    assert len(failed) == 1 and "secret" not in str(failed[0].error)


def test_batch_rules():
    c, _ = make()
    c.graph.create(graph_id="g", name="n")
    batch = c.batch.create(metadata={})
    with pytest.raises(NotFoundError):
        c.batch.get(batch_id="missing")
    with pytest.raises(NotFoundError):
        c.batch.add(batch_id=batch.batch_id, items=items("other", ["x"]))  # unknown graph
    with pytest.raises(BadRequestError):
        c.batch.add(batch_id=batch.batch_id, items=items("g", ["x" * 10_001]))
    c.batch.add(batch_id=batch.batch_id, items=items("g", ["x"]))
    c.batch.process(batch_id=batch.batch_id)
    wait_terminal(c, batch.batch_id)
    with pytest.raises(BadRequestError):
        c.batch.add(batch_id=batch.batch_id, items=items("g", ["y"]))
    with pytest.raises(BadRequestError):
        c.batch.process(batch_id=batch.batch_id)


def test_batch_list_finds_by_metadata():
    c, _ = make()
    for i in range(3):
        c.batch.create(metadata={"mirofish_operation_id": f"op{i}", "graph_id": "g"})
    page = c.batch.list(limit=2, cursor=None)
    assert len(page.batches) == 2 and page.next_cursor == 2
    page2 = c.batch.list(limit=2, cursor=page.next_cursor)
    assert [x.metadata["mirofish_operation_id"] for x in page2.batches] == ["op2"]
    assert page2.next_cursor is None


def test_graph_add_processes_and_returns_episode():
    c, b = make()
    c.graph.create(graph_id="g", name="n")
    ep = c.graph.add(graph_id="g", type="text", data="Alice posted", created_at="2026-12-05T01:02:03Z",
                     source_description="activity", metadata={"round": 1})
    assert ep.uuid_ and ep.processed is True and ep.metadata == {"round": 1}
    assert b.added[0]["reference_time"] == datetime(2026, 12, 5, 1, 2, 3, tzinfo=timezone.utc)
    with pytest.raises(BadRequestError):
        c.graph.add(graph_id="g", type="json", data="{}")


def test_episode_missing():
    c, _ = make()
    with pytest.raises(NotFoundError):
        c.graph.episode.get(uuid_="nope")


def seed(b, group="t_tenant1__g"):
    now = datetime(2026, 12, 5, tzinfo=timezone.utc)
    for i in range(5):
        b.nodes[f"n{i}"] = {"uuid": f"n{i}", "group_id": group, "name": f"Node {i}", "labels": ["Entity", "Company"],
                            "summary": "s", "attributes": {"industry": "tea"}, "created_at": now}
    b.edges["e1"] = {"uuid": "e1", "group_id": group, "name": "SUPPLIES", "fact": "Node 1 supplies tea to Node 2",
                     "source_node_uuid": "n1", "target_node_uuid": "n2", "created_at": now, "valid_at": now,
                     "invalid_at": None, "expired_at": None, "episodes": ["ep1"], "attributes": {}}


def test_paging_with_raw_response_headers():
    c, b = make()
    c.graph.create(graph_id="g", name="n")
    seed(b)
    first = c.graph.node.with_raw_response.get_by_graph_id("g", limit=2)
    assert [n.uuid_ for n in first.data] == ["n4", "n3"]
    cursor = first.headers["zep-next-cursor"]
    second = c.graph.node.with_raw_response.get_by_graph_id("g", limit=2, cursor=cursor)
    third = c.graph.node.with_raw_response.get_by_graph_id("g", limit=2, cursor=second.headers["zep-next-cursor"])
    assert [n.uuid_ for n in third.data] == ["n0"] and "zep-next-cursor" not in third.headers
    edges = c.graph.edge.with_raw_response.get_by_graph_id("g", limit=100)
    e = edges.data[0]
    assert (e.name, e.source_node_uuid, e.episodes) == ("SUPPLIES", "n1", ["ep1"])
    assert e.created_at.startswith("2026-12-05") and e.invalid_at is None


def test_node_get_and_edges():
    c, b = make()
    c.graph.create(graph_id="g", name="n")
    seed(b)
    n = c.graph.node.get(uuid_="n1")
    assert n.labels == ["Entity", "Company"] and n.attributes == {"industry": "tea"}
    assert [e.uuid_ for e in c.graph.node.get_edges(node_uuid="n1")] == ["e1"]


def test_search_scopes_and_limits():
    c, b = make()
    c.graph.create(graph_id="g", name="n")
    seed(b)
    r = c.graph.search(graph_id="g", query="tea", limit=10, scope="edges", reranker="cross_encoder")
    assert [e.uuid_ for e in r.edges] == ["e1"] and not r.nodes
    r = c.graph.search(graph_id="g", query="Node", limit=3, scope="nodes", reranker="rrf")
    assert len(r.nodes) == 3 and not r.edges
    with pytest.raises(BadRequestError):
        c.graph.search(graph_id="g", query="x", scope="episodes")
    with pytest.raises(NotFoundError):
        c.graph.search(graph_id="missing", query="x")


def test_works_with_the_engines_paging_helper():
    """The MiroFish engine's own fetch_all_nodes must page through the shim unchanged."""
    import sys
    from pathlib import Path
    backend_dir = Path(__file__).resolve().parents[2] / "upstream" / "backend"
    sys.path.insert(0, str(backend_dir))
    shadow = sys.modules.get("app")
    if shadow is not None and not hasattr(shadow, "__path__"):  # the service's app.py, not the engine's package
        del sys.modules["app"]
    try:
        from app.utils.zep_paging import fetch_all_edges, fetch_all_nodes
    except ImportError as exc:  # the engine's deps (flask etc.) are not installed here
        pytest.skip(f"MiroFish backend not importable: {exc}")
    finally:
        sys.path.remove(str(backend_dir))
        if shadow is not None:
            sys.modules["app"] = shadow
    c, b = make()
    c.graph.create(graph_id="g", name="n")
    seed(b)
    assert len(fetch_all_nodes(c, "g", page_size=2)) == 5
    assert len(fetch_all_edges(c, "g")) == 1
