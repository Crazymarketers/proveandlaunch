# SPDX-License-Identifier: Apache-2.0
"""Free stand-in model: short fixed replies in the OpenAI format."""
from __future__ import annotations

import json
import time

EMBEDDING_DIM = 1536


def wants_json(body: dict) -> bool:
    rf = body.get("response_format") or {}
    return isinstance(rf, dict) and rf.get("type") in ("json_object", "json_schema")


def chat(body: dict) -> dict:
    content = "{}" if wants_json(body) else "OK"
    return {"id": "mock-" + str(int(time.time() * 1000)), "object": "chat.completion", "created": int(time.time()),
            "model": body.get("model", "mock-model"),
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}}


def chat_stream(body: dict) -> str:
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
    inputs = body.get("input")
    items = inputs if isinstance(inputs, list) else [inputs]
    return {"object": "list", "model": body.get("model", "mock-embedding"),
            "data": [{"object": "embedding", "index": i, "embedding": [0.0] * EMBEDDING_DIM} for i in range(len(items))],
            "usage": {"prompt_tokens": 2 * len(items), "total_tokens": 2 * len(items)}}
