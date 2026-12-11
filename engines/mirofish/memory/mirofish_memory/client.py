# SPDX-License-Identifier: AGPL-3.0-only
"""A Zep Cloud look-alike client backed by our own graph store (Graphiti on Neo4j).

It answers exactly the calls the MiroFish engine makes on zep_cloud.client.Zep, with the same response types, so
the engine runs unchanged. Every graph id is stored under a namespace (one per tenant), so one tenant's run can
never read another tenant's graph, even by guessing ids.
"""
from __future__ import annotations

import logging
import re
import threading
import uuid as uuidlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from zep_cloud import BadRequestError, NotFoundError
from zep_cloud.types import (ApiError, BatchItemDetail, BatchItemListResponse, BatchListResponse, BatchProgress,
                             BatchSummary, EntityEdge, EntityNode, Episode, Graph, GraphSearchResults)

from . import ontology as onto

log = logging.getLogger("mirofish_memory")

GRAPH_ID = re.compile(r"^[A-Za-z0-9_-]{1,100}$")
MAX_ITEM_CHARS = 10_000
MAX_QUERY_CHARS = 400
MAX_LIMIT = 50
NEXT_CURSOR = "zep-next-cursor"


def _bad(message: str) -> BadRequestError:
    return BadRequestError(body=ApiError(message=message))


def _missing(message: str) -> NotFoundError:
    return NotFoundError(body=ApiError(message=message))


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_time(value: Any) -> datetime:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    return _now()


def _node(d: dict) -> EntityNode:
    return EntityNode(uuid_=d["uuid"], name=d.get("name") or "", labels=list(d.get("labels") or []),
                      summary=d.get("summary") or "", attributes=dict(d.get("attributes") or {}),
                      created_at=_iso(d.get("created_at")) or _iso(_now()))


def _edge(d: dict) -> EntityEdge:
    return EntityEdge(uuid_=d["uuid"], name=d.get("name") or "", fact=d.get("fact") or "",
                      source_node_uuid=d["source_node_uuid"], target_node_uuid=d["target_node_uuid"],
                      created_at=_iso(d.get("created_at")) or _iso(_now()), valid_at=_iso(d.get("valid_at")),
                      invalid_at=_iso(d.get("invalid_at")), expired_at=_iso(d.get("expired_at")),
                      episodes=[str(e) for e in d.get("episodes") or []], attributes=dict(d.get("attributes") or {}))


@dataclass
class RawResponse:
    """A response shaped like the client library expects, so our memory can stand in for Zep Cloud."""
    data: list
    headers: dict


@dataclass
class _Item:
    sequence_index: int
    graph_id: str
    data: str
    source_description: str
    metadata: dict
    created_at: datetime
    episode_uuid: str = field(default_factory=lambda: str(uuidlib.uuid4()))
    status: str = "queued"
    error: dict | None = None

    def detail(self) -> BatchItemDetail:
        done = self.status == "succeeded"
        return BatchItemDetail(sequence_index=self.sequence_index, graph_id=self.graph_id, kind="graph_episode",
                               episode_uuid=self.episode_uuid, source_uuid=self.episode_uuid if done else None,
                               status=self.status, error=self.error, created_at=_iso(self.created_at))


@dataclass
class _Batch:
    batch_id: str
    metadata: dict
    created_at: datetime
    items: list[_Item] = field(default_factory=list)
    status: str = "draft"
    completed_at: datetime | None = None

    def summary(self) -> BatchSummary:
        counts = {s: sum(1 for i in self.items if i.status == s) for s in ("queued", "processing", "succeeded", "failed")}
        total = len(self.items)
        finished = counts["succeeded"] + counts["failed"]
        progress = BatchProgress(total_items=total, queued_items=counts["queued"],
                                 processing_items=counts["processing"], succeeded_items=counts["succeeded"],
                                 failed_items=counts["failed"],
                                 percent_complete=(100.0 * finished / total) if total else 0.0)
        return BatchSummary(batch_id=self.batch_id, metadata=dict(self.metadata), status=self.status,
                            item_count=total, progress=progress, created_at=_iso(self.created_at),
                            completed_at=_iso(self.completed_at))


class GraphitiZep:
    """Drop-in for zep_cloud.client.Zep as the MiroFish engine uses it."""

    def __init__(self, backend: Any, *, namespace: str = ""):
        if namespace and not GRAPH_ID.match(namespace):
            raise ValueError("namespace must match [A-Za-z0-9_-]{1,100}")
        self._backend = backend
        self._namespace = namespace
        self._lock = threading.RLock()
        self._batches: dict[str, _Batch] = {}
        self._batch_order: list[str] = []
        self._pending: set[str] = set()
        self._episode_meta: dict[str, dict] = {}
        self.graph = _GraphApi(self)
        self.batch = _BatchApi(self)

    # ids -------------------------------------------------------------------------------------------------------
    def _group(self, graph_id: Any) -> str:
        if not isinstance(graph_id, str) or not GRAPH_ID.match(graph_id):
            raise _bad("graph_id must be 1-100 letters, digits, '-' or '_'")
        return f"{self._namespace}__{graph_id}" if self._namespace else graph_id

    def _graph_id(self, group_id: str) -> str:
        prefix = f"{self._namespace}__" if self._namespace else ""
        return group_id[len(prefix):]

    def _mine(self, record: dict | None) -> bool:
        if not record:
            return False
        group = str(record.get("group_id") or "")
        return group.startswith(f"{self._namespace}__") if self._namespace else True

    def _existing_group(self, graph_id: Any) -> str:
        group = self._group(graph_id)
        if self._backend.get_graph(group) is None:
            raise _missing("graph not found")
        return group

    # episodes --------------------------------------------------------------------------------------------------
    def _ingest(self, group: str, episode_uuid: str, body: str, source_description: str, when: datetime) -> None:
        graph = self._backend.get_graph(group)
        if graph is None:
            raise _missing("graph not found")
        self._backend.add_episode(group, episode_uuid, body, source_description, when, graph.get("ontology"))

    def _run_batch(self, batch: _Batch) -> None:
        with self._lock:
            batch.status = "processing"
        for item in batch.items:
            with self._lock:
                item.status = "processing"
            try:
                self._ingest(self._group(item.graph_id), item.episode_uuid, item.data, item.source_description,
                             item.created_at)
                status, error = "succeeded", None
            except Exception as exc:  # noqa: BLE001 - one bad chunk must not stop the batch
                log.warning("memory: batch %s item %s failed: %s", batch.batch_id, item.sequence_index,
                            type(exc).__name__)
                status, error = "failed", {"code": type(exc).__name__}  # never echo chunk text back
            with self._lock:
                item.status, item.error = status, error
                self._pending.discard(item.episode_uuid)
        with self._lock:
            failed = sum(1 for i in batch.items if i.status == "failed")
            batch.status = "succeeded" if failed == 0 else ("failed" if failed == len(batch.items) else "partial")
            batch.completed_at = _now()


class _GraphApi:
    def __init__(self, c: GraphitiZep):
        self._c = c
        self.node = _NodeApi(c)
        self.edge = _EdgeApi(c)
        self.episode = _EpisodeApi(c)

    def create(self, *, graph_id: str, name: str | None = None, description: str | None = None, **_: Any) -> Graph:
        group = self._c._group(graph_id)
        made = self._c._backend.create_graph(group, (name or "")[:200], (description or "")[:1000])
        if made is None:
            raise _bad("graph already exists")
        return Graph(graph_id=graph_id, name=made.get("name"), description=made.get("description"),
                     created_at=_iso(made.get("created_at")))

    def get(self, graph_id: str, **_: Any) -> Graph:
        g = self._c._backend.get_graph(self._c._group(graph_id))
        if g is None:
            raise _missing("graph not found")
        return Graph(graph_id=graph_id, name=g.get("name"), description=g.get("description"),
                     created_at=_iso(g.get("created_at")))

    def delete(self, *, graph_id: str, **_: Any) -> None:
        if not self._c._backend.delete_graph(self._c._group(graph_id)):
            raise _missing("graph not found")

    def set_ontology(self, *, graph_ids: list[str] | None = None, entities: dict | None = None,
                     edges: dict | None = None, **_: Any) -> None:
        if not graph_ids:
            raise _bad("set_ontology needs graph_ids")
        groups = [self._c._existing_group(g) for g in graph_ids]
        stored = onto.to_json(entities, edges)
        for group in groups:
            self._c._backend.set_ontology(group, stored)

    def add(self, *, graph_id: str, data: str, type: str = "text", created_at: str | None = None,
            source_description: str | None = None, metadata: dict | None = None, **_: Any) -> Episode:
        if type != "text":
            raise _bad("only text episodes are supported")
        if not isinstance(data, str) or not data or len(data) > MAX_ITEM_CHARS:
            raise _bad(f"data must be 1-{MAX_ITEM_CHARS} characters")
        group = self._c._existing_group(graph_id)
        episode_uuid = str(uuidlib.uuid4())
        when = _parse_time(created_at)
        self._c._ingest(group, episode_uuid, data, (source_description or "")[:500], when)
        with self._c._lock:
            self._c._episode_meta[episode_uuid] = dict(metadata or {})
        return Episode(uuid_=episode_uuid, content=data, created_at=_iso(when), processed=True,
                       source_description=source_description, metadata=dict(metadata or {}))

    def search(self, *, graph_id: str, query: str, limit: int | None = 10, scope: str | None = "edges",
               reranker: str | None = None, **_: Any) -> GraphSearchResults:
        scope = scope or "edges"
        if scope not in ("edges", "nodes"):
            raise _bad("scope must be edges or nodes")
        if not isinstance(query, str) or not query.strip():
            raise _bad("query must not be empty")
        group = self._c._existing_group(graph_id)
        n = max(1, min(int(limit or 10), MAX_LIMIT))
        hits = self._c._backend.search(group, query.strip()[:MAX_QUERY_CHARS], n, scope)[:n]
        if scope == "edges":
            return GraphSearchResults(edges=[_edge(h) for h in hits], nodes=[])
        return GraphSearchResults(nodes=[_node(h) for h in hits], edges=[])


class _Paged:
    def __init__(self, c: GraphitiZep, lister: str, convert):
        self._c, self._lister, self._convert = c, lister, convert

    def get_by_graph_id(self, graph_id: str, *, limit: int | None = None, cursor: str | None = None,
                        **_: Any) -> RawResponse:
        group = self._c._existing_group(graph_id)
        n = max(1, min(int(limit or 100), 100))
        rows = getattr(self._c._backend, self._lister)(group, n, cursor or None)
        headers = {NEXT_CURSOR: rows[-1]["uuid"]} if len(rows) == n else {}
        return RawResponse(data=[self._convert(r) for r in rows], headers=headers)


class _NodeApi:
    def __init__(self, c: GraphitiZep):
        self._c = c
        self.with_raw_response = _Paged(c, "list_nodes", _node)

    def get(self, *, uuid_: str, **_: Any) -> EntityNode:
        record = self._c._backend.get_node(uuid_)
        if not self._c._mine(record):
            raise _missing("node not found")
        return _node(record)

    def get_edges(self, *, node_uuid: str, **_: Any) -> list[EntityEdge]:
        if not self._c._mine(self._c._backend.get_node(node_uuid)):
            raise _missing("node not found")
        return [_edge(e) for e in self._c._backend.node_edges(node_uuid) if self._c._mine(e)]


class _EdgeApi:
    def __init__(self, c: GraphitiZep):
        self.with_raw_response = _Paged(c, "list_edges", _edge)


class _EpisodeApi:
    def __init__(self, c: GraphitiZep):
        self._c = c

    def get(self, *, uuid_: str, **_: Any) -> Episode:
        with self._c._lock:
            pending = uuid_ in self._c._pending
            meta = self._c._episode_meta.get(uuid_)
            item = next((i for b in self._c._batches.values() for i in b.items if i.episode_uuid == uuid_), None)
        if pending and item is not None:
            return Episode(uuid_=uuid_, content=item.data, created_at=_iso(item.created_at), processed=False,
                           source_description=item.source_description, metadata=dict(item.metadata))
        record = self._c._backend.get_episode(uuid_)
        if not self._c._mine(record):
            raise _missing("episode not found")
        if meta is None and item is not None:
            meta = item.metadata
        return Episode(uuid_=uuid_, content=record.get("content") or "", created_at=_iso(record.get("created_at")),
                       processed=True, source_description=record.get("source_description"),
                       metadata=dict(meta or {}))


class _BatchApi:
    def __init__(self, c: GraphitiZep):
        self._c = c

    def _get(self, batch_id: str) -> _Batch:
        batch = self._c._batches.get(batch_id)
        if batch is None:
            raise _missing("batch not found")
        return batch

    def create(self, *, metadata: dict | None = None, **_: Any) -> BatchSummary:
        batch = _Batch(batch_id=str(uuidlib.uuid4()), metadata=dict(metadata or {}), created_at=_now())
        with self._c._lock:
            self._c._batches[batch.batch_id] = batch
            self._c._batch_order.append(batch.batch_id)
        return batch.summary()

    def add(self, *, batch_id: str, items: list, **_: Any) -> list[BatchItemDetail]:
        with self._c._lock:
            batch = self._get(batch_id)
            if batch.status != "draft":
                raise _bad("items can only be added to a draft batch")
            new: list[_Item] = []
            for raw in items or []:
                if getattr(raw, "type", None) != "graph_episode" or (getattr(raw, "data_type", None) or "text") != "text":
                    raise _bad("only text graph episodes are supported")
                data = getattr(raw, "data", None) or getattr(raw, "content", None)
                if not isinstance(data, str) or not data or len(data) > MAX_ITEM_CHARS:
                    raise _bad(f"each item needs 1-{MAX_ITEM_CHARS} characters of data")
                graph_id = getattr(raw, "graph_id", None)
                self._c._existing_group(graph_id)
                new.append(_Item(sequence_index=len(batch.items) + len(new), graph_id=graph_id, data=data,
                                 source_description=(getattr(raw, "source_description", None) or "")[:500],
                                 metadata=dict(getattr(raw, "metadata", None) or {}),
                                 created_at=_parse_time(getattr(raw, "created_at", None))))
            batch.items.extend(new)
            return [i.detail() for i in new]

    def process(self, *, batch_id: str, **_: Any) -> BatchSummary:
        with self._c._lock:
            batch = self._get(batch_id)
            if batch.status != "draft":
                raise _bad("batch was already processed")
            if not batch.items:
                raise _bad("batch has no items")
            batch.status = "queued"
            self._c._pending.update(i.episode_uuid for i in batch.items)
        threading.Thread(target=self._c._run_batch, args=(batch,), name=f"memory-batch-{batch_id[:8]}",
                         daemon=True).start()
        return batch.summary()

    def get(self, *, batch_id: str, **_: Any) -> BatchSummary:
        with self._c._lock:
            return self._get(batch_id).summary()

    def list(self, *, limit: int | None = None, cursor: int | None = None, **_: Any) -> BatchListResponse:
        n = max(1, min(int(limit or 100), 100))
        start = int(cursor or 0)
        with self._c._lock:
            ids = self._c._batch_order[start:start + n]
            more = start + n < len(self._c._batch_order)
            return BatchListResponse(batches=[self._c._batches[i].summary() for i in ids],
                                     next_cursor=start + n if more else None)

    def list_items(self, *, batch_id: str, limit: int | None = None, cursor: int | None = None,
                   **_: Any) -> BatchItemListResponse:
        n = max(1, min(int(limit or 100), 100))
        start = int(cursor or 0)
        with self._c._lock:
            batch = self._get(batch_id)
            page = batch.items[start:start + n]
            more = start + n < len(batch.items)
            return BatchItemListResponse(items=[i.detail() for i in page], next_cursor=start + n if more else None)
