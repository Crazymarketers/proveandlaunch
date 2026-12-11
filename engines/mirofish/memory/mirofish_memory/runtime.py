# SPDX-License-Identifier: AGPL-3.0-only
"""The one memory client a run uses. The service's runner opens it; the engine's get_zep_client() returns it."""
from __future__ import annotations

import os
import re
import threading
from contextlib import contextmanager
from typing import Iterator

from .client import GraphitiZep

_lock = threading.Lock()
_current: GraphitiZep | None = None
STALE_GRAPH_HOURS = 3


def enabled() -> bool:
    """True when the engine should use our own memory (MIROFISH_MEMORY=graphiti) instead of Zep Cloud, whose terms allow training on our data."""
    return os.environ.get("MIROFISH_MEMORY", "").strip().lower() == "graphiti"


def configured() -> bool:
    """True when our memory is on and its Neo4j database is set."""
    return enabled() and bool(os.environ.get("NEO4J_URI")) and bool(os.environ.get("NEO4J_PASSWORD"))


def namespace_for(tenant_id: str) -> str:
    """The memory namespace for one business. Each business's memory is kept apart by this, so one run can't read another business's graph."""
    safe = re.sub(r"[^A-Za-z0-9_-]", "", str(tenant_id))[:64]
    if not safe:
        raise ValueError("tenant id is empty")
    return f"t_{safe}"


def current_client() -> GraphitiZep:
    """The memory client for the run in progress. Fails if no run opened one, so memory is never used outside a run's business."""
    with _lock:
        if _current is None:
            raise RuntimeError("memory is not open for this run")
        return _current


@contextmanager
def open_for_run(*, tenant_id: str, llm_base_url: str, llm_api_key: str, llm_model: str,
                 embedding_model: str, backend=None) -> Iterator[GraphitiZep]:
    """Open the tenant's memory for the length of one run, then close the database connection."""
    global _current
    if backend is None:
        from .graphiti_backend import GraphitiBackend  # noqa: PLC0415 - heavy import, only when used
        backend = GraphitiBackend(neo4j_uri=os.environ["NEO4J_URI"], neo4j_user=os.environ.get("NEO4J_USER", "neo4j"),
                                  neo4j_password=os.environ["NEO4J_PASSWORD"], llm_base_url=llm_base_url,
                                  llm_api_key=llm_api_key, llm_model=llm_model, embedding_model=embedding_model)
    # A run that was killed (time limit, cancel) can't delete its graph. Runs last at most 2 hours, so anything
    # older than 3 hours is left over: remove it before starting.
    backend.sweep(STALE_GRAPH_HOURS)
    client = GraphitiZep(backend, namespace=namespace_for(tenant_id))
    with _lock:
        _current = client
    try:
        yield client
    finally:
        with _lock:
            _current = None
        backend.close()
