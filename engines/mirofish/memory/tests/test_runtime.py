import os
# SPDX-License-Identifier: AGPL-3.0-only
import pytest

from fake_backend import FakeBackend
from mirofish_memory import configured, current_client, namespace_for, open_for_run


def test_open_for_run_sets_and_clears_the_client():
    b = FakeBackend()
    with pytest.raises(RuntimeError):
        current_client()
    with open_for_run(tenant_id="11111111-2222-3333-4444-555555555555", llm_base_url="u", llm_api_key="k",
                      llm_model="m", embedding_model="e", backend=b) as c:
        assert current_client() is c
        c.graph.create(graph_id="g", name="n")
    assert "t_11111111-2222-3333-4444-555555555555__g" in b.graphs
    assert b.closed
    with pytest.raises(RuntimeError):
        current_client()


def test_namespace_strips_unsafe_characters():
    assert namespace_for("a b;c/../d") == "t_abcd"
    with pytest.raises(ValueError):
        namespace_for(";;")


def test_configured_needs_mode_uri_and_password(monkeypatch):
    import mirofish_memory.runtime as rt
    monkeypatch.setattr(rt, "_neo4j_secret", None)  # an earlier run in this process may have taken the password
    monkeypatch.setenv("MIROFISH_MEMORY", "graphiti")
    monkeypatch.setenv("NEO4J_URI", "bolt://x")
    monkeypatch.delenv("NEO4J_PASSWORD", raising=False)
    assert not configured()
    monkeypatch.setenv("NEO4J_PASSWORD", "p")
    assert configured()
    monkeypatch.setenv("MIROFISH_MEMORY", "zep")
    assert not configured()


def test_open_for_run_sweeps_graphs_left_by_killed_runs():
    b = FakeBackend()
    with open_for_run(tenant_id="t1", llm_base_url="u", llm_api_key="k", llm_model="m", embedding_model="e",
                      backend=b):
        pass
    assert b.swept_hours == [3]


def test_password_leaves_the_environment_once_taken(monkeypatch):
    """Engine code and the simulation processes it starts must not inherit the Neo4j password (security check R3)."""
    import mirofish_memory.runtime as rt
    monkeypatch.setattr(rt, "_neo4j_secret", None)
    monkeypatch.setenv("MIROFISH_MEMORY", "graphiti")
    monkeypatch.setenv("NEO4J_URI", "bolt://x")
    monkeypatch.setenv("NEO4J_PASSWORD", "p")
    assert rt.take_neo4j_password() == "p"
    assert "NEO4J_PASSWORD" not in os.environ
    assert rt.take_neo4j_password() == "p"  # still there for the run's own memory connection
    assert configured()
