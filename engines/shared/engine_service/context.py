# SPDX-License-Identifier: Apache-2.0
"""What a scenario sees: RunContext, its assets, and ScenarioSpec (how a scenario is registered)."""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from pydantic import BaseModel

MAX_RESULT_BYTES = 1_000_000


@dataclass(frozen=True)
class Asset:
    """One file sent with a run (an ad image, for example)."""
    n: int
    path: Path
    content_type: str


@dataclass(frozen=True)
class ScenarioSpec:
    """One scenario an engine offers: the function that runs it and its input schema."""
    run: Callable[[BaseModel, "RunContext"], dict]
    inputs: type[BaseModel]


def check_result(result: Any) -> dict:
    """Results must be strict JSON (no NaN, Infinity, datetimes or arrays) so every later read can render them."""
    if not isinstance(result, dict):
        raise TypeError("a scenario result must be a dict")
    try:
        text = json.dumps(result, allow_nan=False)
    except (TypeError, ValueError) as e:
        raise ValueError(f"a scenario result must be plain JSON: {e}") from None
    if len(text.encode()) > MAX_RESULT_BYTES:
        raise ValueError("a scenario result must be at most 1 MB as JSON")
    return json.loads(text)


@dataclass
class RunContext:
    """What a scenario gets for one run: the business, a work folder, assets and the model address (our own metering gateway, never the provider's)."""
    run_id: str
    tenant_id: str
    llm_base_url: str  # the service's own metering gateway, never the provider
    llm_api_key: str = field(repr=False)  # an internal key for this run only, never the provider key
    llm_model: str
    embedding_model: str
    workdir: Path
    assets: list[Asset] = field(default_factory=list)
    _conn: Any = field(default=None, repr=False)
    _stop: Any = field(default=None, repr=False)
    _last: dict | None = field(default=None, repr=False)

    def report_phase(self, name: str) -> None:
        self._send(("phase", str(name)[:100]))

    def save_partial(self, result: dict) -> None:
        self._last = check_result(result)
        self._send(("partial", self._last))

    def last_partial(self) -> dict | None:
        return self._last

    def should_stop(self) -> bool:
        return bool(self._stop is not None and self._stop.is_set())

    def _send(self, message) -> None:
        if self._conn is not None:
            self._conn.send(message)
