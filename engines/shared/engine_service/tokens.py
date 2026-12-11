# SPDX-License-Identifier: Apache-2.0
"""Token estimates for replies that come back without a usage block."""
from __future__ import annotations

import math
from functools import lru_cache


@lru_cache(maxsize=1)
def _encoder():
    try:
        import tiktoken

        return tiktoken.get_encoding("cl100k_base")
    except Exception:  # offline image without the cached encoding: fall back to a character estimate
        return None


def estimate(text: str) -> int:
    """Estimates tokens in a text (for limits before the model answers)."""
    if not text:
        return 0
    enc = _encoder()
    return len(enc.encode(text, disallowed_special=())) if enc else math.ceil(len(text) / 4)


def messages_text(messages) -> str:
    """The text of chat messages, for token estimates."""
    parts = []
    for m in messages or []:
        content = m.get("content") if isinstance(m, dict) else None
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            parts += [c.get("text", "") for c in content if isinstance(c, dict)]
    return "\n".join(parts)
