# SPDX-License-Identifier: Apache-2.0
"""Free stand-in model: short fixed replies in the OpenAI format."""
from __future__ import annotations

import json
import time

EMBEDDING_DIM = 1536


def wants_json(body: dict) -> bool:
    """True when the request asks for a JSON answer."""
    rf = body.get("response_format") or {}
    return isinstance(rf, dict) and rf.get("type") in ("json_object", "json_schema")


def minimal_instance(schema: dict, defs: dict | None = None, depth: int = 0):
    """The smallest value that satisfies a JSON schema: empty lists, empty strings, zeros, required keys only."""
    defs = defs if defs is not None else (schema.get("$defs") or schema.get("definitions") or {})
    if depth > 20 or not isinstance(schema, dict):
        return None
    ref = schema.get("$ref")
    if isinstance(ref, str):
        return minimal_instance(defs.get(ref.rsplit("/", 1)[-1], {}), defs, depth + 1)
    if "const" in schema:
        return schema["const"]
    if schema.get("enum"):
        return schema["enum"][0]
    for key in ("anyOf", "oneOf", "allOf"):
        options = schema.get(key)
        if options:
            if key != "allOf" and any(o.get("type") == "null" for o in options if isinstance(o, dict)):
                return None
            return minimal_instance(options[0], defs, depth + 1)
    kind = schema.get("type")
    if isinstance(kind, list):
        if "null" in kind:
            return None
        kind = kind[0] if kind else None
    if kind == "object" or "properties" in schema:
        props = schema.get("properties") or {}
        return {k: minimal_instance(props.get(k, {}), defs, depth + 1) for k in schema.get("required") or []}
    return {"array": [], "string": "", "integer": 0, "number": 0, "boolean": False}.get(kind)


def _json_reply(body: dict) -> str:
    rf = body.get("response_format") or {}
    schema = (rf.get("json_schema") or {}).get("schema") if rf.get("type") == "json_schema" else None
    return json.dumps(minimal_instance(schema)) if isinstance(schema, dict) else "{}"


def chat(body: dict) -> dict:
    """A fixed, offline chat answer, so engines can be tested with no model and no cost."""
    content = _json_reply(body) if wants_json(body) else "OK"
    return {"id": "mock-" + str(int(time.time() * 1000)), "object": "chat.completion", "created": int(time.time()),
            "model": body.get("model", "mock-model"),
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}}


def chat_stream(body: dict) -> str:
    """The mock answer as a stream, for engine code that streams."""
    reply = chat(body)
    content = reply["choices"][0]["message"]["content"]
    chunks = [
        {"id": reply["id"], "object": "chat.completion.chunk", "model": reply["model"],
         "choices": [{"index": 0, "delta": {"role": "assistant", "content": content}, "finish_reason": None}]},
        {"id": reply["id"], "object": "chat.completion.chunk", "model": reply["model"],
         "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
        {"id": reply["id"], "object": "chat.completion.chunk", "model": reply["model"], "choices": [],
         "usage": reply["usage"]},
    ]
    return "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"


def embeddings(body: dict) -> dict:
    """Deterministic mock embeddings."""
    inputs = body.get("input")
    items = inputs if isinstance(inputs, list) else [inputs]
    return {"object": "list", "model": body.get("model", "mock-embedding"),
            "data": [{"object": "embedding", "index": i, "embedding": [0.0] * EMBEDDING_DIM} for i in range(len(items))],
            "usage": {"prompt_tokens": 2 * len(items), "total_tokens": 2 * len(items)}}
