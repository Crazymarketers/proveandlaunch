# SPDX-License-Identifier: AGPL-3.0-only
"""Turn the Zep ontology classes the MiroFish engine builds into plain JSON, and that JSON into Graphiti types."""
from __future__ import annotations

import re
from typing import Any, Optional

from pydantic import BaseModel, Field, create_model

_TYPES = {"string": "Text", "integer": "Int", "number": "Float", "boolean": "Boolean"}
_PY = {"Text": str, "Int": int, "Float": float, "Boolean": bool}
# Fields Graphiti keeps for itself on every node and edge. A custom field with one of these names is renamed.
RESERVED = frozenset({"uuid", "name", "group_id", "labels", "created_at", "summary", "attributes", "name_embedding",
                      "fact", "fact_embedding", "episodes", "expired_at", "valid_at", "invalid_at",
                      "source_node_uuid", "target_node_uuid", "reference_time"})
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


def _fields(model: type[BaseModel]) -> dict[str, dict]:
    schema = model.model_json_schema()
    out: dict[str, dict] = {}
    for name, prop in (schema.get("properties") or {}).items():
        kind = prop.get("type")
        if kind is None:  # Optional[...] without the Zep schema helper: look inside anyOf
            kind = next((p.get("type") for p in prop.get("anyOf", []) if p.get("type") != "null"), "string")
        safe = f"entity_{name}" if name in RESERVED else name
        if not _IDENT.match(safe):
            continue
        out[safe] = {"type": _TYPES.get(kind, "Text"), "description": str(prop.get("description") or "")[:500]}
    return out


def _doc(model: type) -> str:
    return (model.__doc__ or "").strip()[:1000]


def to_json(entities: dict[str, type[BaseModel]] | None, edges: dict[str, Any] | None) -> dict:
    """Zep set_ontology arguments -> JSON we can store next to the graph."""
    result: dict[str, dict] = {"entities": {}, "edges": {}}
    for name, model in (entities or {}).items():
        if _IDENT.match(name):
            result["entities"][name] = {"description": _doc(model), "fields": _fields(model)}
    for name, value in (edges or {}).items():
        model, source_targets = value
        if not _IDENT.match(name):
            continue
        pairs = [[getattr(st, "source", None) or "Entity", getattr(st, "target", None) or "Entity"]
                 for st in (source_targets or [])]
        result["edges"][name] = {"description": _doc(model), "fields": _fields(model), "source_targets": pairs}
    return result


def _model(name: str, spec: dict) -> type[BaseModel]:
    fields = {f: (Optional[_PY[v["type"]]], Field(default=None, description=v["description"]))
              for f, v in spec["fields"].items()}
    model = create_model(name, __doc__=spec["description"] or f"A {name}.", **fields)
    return model


def to_graphiti(ontology: dict | None) -> dict:
    """Stored JSON -> keyword arguments for Graphiti.add_episode (entity_types, edge_types, edge_type_map)."""
    if not ontology:
        return {}
    entity_types = {n: _model(n, s) for n, s in ontology.get("entities", {}).items()}
    edge_types = {n: _model(n, s) for n, s in ontology.get("edges", {}).items()}
    edge_type_map: dict[tuple[str, str], list[str]] = {}
    for name, spec in ontology.get("edges", {}).items():
        for source, target in spec.get("source_targets") or [["Entity", "Entity"]]:
            edge_type_map.setdefault((source, target), []).append(name)
    out: dict[str, Any] = {}
    if entity_types:
        out["entity_types"] = entity_types
    if edge_types:
        out["edge_types"] = edge_types
        out["edge_type_map"] = edge_type_map
    return out
