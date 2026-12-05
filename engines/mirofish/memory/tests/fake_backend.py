# SPDX-License-Identifier: AGPL-3.0-only
"""In-memory stand-in for the Graphiti backend, for unit tests of the Zep-compatible client."""
from __future__ import annotations

import threading
from datetime import datetime, timezone


class FakeBackend:
    def __init__(self, fail_on: str | None = None):
        self.graphs: dict[str, dict] = {}
        self.episodes: dict[str, dict] = {}
        self.nodes: dict[str, dict] = {}
        self.edges: dict[str, dict] = {}
        self.added: list[dict] = []
        self.fail_on = fail_on
        self.release = threading.Event()
        self.release.set()
        self.closed = False
        self.swept_hours: list[int] = []

    def create_graph(self, group_id, name, description):
        if group_id in self.graphs:
            return None
        self.graphs[group_id] = {"name": name, "description": description,
                                 "created_at": datetime(2026, 12, 5, tzinfo=timezone.utc), "ontology": None}
        return self.graphs[group_id]

    def get_graph(self, group_id):
        return self.graphs.get(group_id)

    def delete_graph(self, group_id):
        existed = self.graphs.pop(group_id, None) is not None
        for store in (self.nodes, self.edges, self.episodes):
            for k in [k for k, v in store.items() if v["group_id"] == group_id]:
                del store[k]
        return existed

    def set_ontology(self, group_id, ontology):
        self.graphs[group_id]["ontology"] = ontology

    def add_episode(self, group_id, uuid, body, source_description, reference_time, ontology):
        self.release.wait(5)
        if self.fail_on and self.fail_on in body:
            raise RuntimeError("extraction failed")
        self.added.append({"group_id": group_id, "uuid": uuid, "body": body, "ontology": ontology,
                           "reference_time": reference_time})
        self.episodes[uuid] = {"uuid": uuid, "group_id": group_id, "content": body,
                               "created_at": reference_time, "source_description": source_description}

    def get_episode(self, uuid):
        return self.episodes.get(uuid)

    def get_node(self, uuid):
        return self.nodes.get(uuid)

    def node_edges(self, uuid):
        return [e for e in self.edges.values() if uuid in (e["source_node_uuid"], e["target_node_uuid"])]

    def _page(self, store, group_id, limit, cursor):
        items = sorted((v for v in store.values() if v["group_id"] == group_id), key=lambda v: v["uuid"], reverse=True)
        if cursor:
            items = [v for v in items if v["uuid"] < cursor]
        return items[:limit]

    def list_nodes(self, group_id, limit, cursor):
        return self._page(self.nodes, group_id, limit, cursor)

    def list_edges(self, group_id, limit, cursor):
        return self._page(self.edges, group_id, limit, cursor)

    def search(self, group_id, query, limit, scope):
        store = self.edges if scope == "edges" else self.nodes
        key = "fact" if scope == "edges" else "name"
        hits = [v for v in store.values() if v["group_id"] == group_id and query.lower() in v[key].lower()]
        return hits[:limit]

    def sweep(self, older_than_hours):
        self.swept_hours.append(older_than_hours)
        return 0

    def close(self):
        self.closed = True
