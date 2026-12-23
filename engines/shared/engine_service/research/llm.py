# SPDX-License-Identifier: Apache-2.0
"""A small chat client for scenarios that talk to the model themselves (instead of through an engine's own client).

It only ever talks to the run's metering gateway (``ctx.llm_base_url``), so every call is counted against the run's
token budget and the real provider key never enters the scenario process. Structured answers are asked for as JSON,
pulled out of the reply and validated with a pydantic model; a reply that still doesn't fit after a retry fails the
run, because a made-up default would look like a real participant's answer.
"""
from __future__ import annotations

import json
import re
from typing import Optional, Protocol, TypeVar

import httpx
from pydantic import BaseModel, ValidationError

from ..prompts import NOTICE

T = TypeVar("T", bound=BaseModel)
_JSON = re.compile(r"\{.*\}", re.S)


class ModelUnusable(RuntimeError):
    """The model's answers can't be used (not JSON, or the wrong shape). The run fails; nothing is invented."""


class Chat(Protocol):
    """The model contract research scenarios use, so tests can swap in a fake."""
    def complete(self, system: str, user: str, *, max_tokens: int = 600, temperature: float = 0.7,
                 seed: Optional[int] = None, json_mode: bool = False) -> str: ...


class GatewayChat:
    """OpenAI-compatible chat completions through the run's gateway."""

    def __init__(self, ctx, timeout: float = 180.0):
        self._url = ctx.llm_base_url.rstrip("/") + "/chat/completions"
        self._key = ctx.llm_api_key
        self._model = ctx.llm_model
        self._client = httpx.Client(timeout=timeout)
        self.calls = 0

    def complete(self, system: str, user: str, *, max_tokens: int = 600, temperature: float = 0.7,
                 seed: Optional[int] = None, json_mode: bool = False) -> str:
        body: dict = {"model": self._model, "max_tokens": max_tokens, "temperature": temperature,
                      "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        if seed is not None:
            body["seed"] = seed
        if json_mode:
            body["response_format"] = {"type": "json_object"}
        r = self._client.post(self._url, json=body, headers={"authorization": f"Bearer {self._key}"})
        self.calls += 1
        # A provider that stayed busy also answers 429; only the gateway's own refusal means the budget is spent.
        if r.status_code == 429 and "budget_exhausted" in r.text:
            raise BudgetSpent()
        r.raise_for_status()
        return str(r.json()["choices"][0]["message"]["content"] or "")


class BudgetSpent(RuntimeError):
    """The gateway refused a call: the run's token budget is used up."""


def extract_json(text: str) -> dict:
    """The first JSON object in a reply, also when the model wraps it in prose or a code fence."""
    text = text.strip()
    if text.startswith("```"):
        text = text.strip("`")
        text = text[text.find("{"):] if "{" in text else text
    try:
        v = json.loads(text)
        if isinstance(v, dict):
            return v
    except ValueError:
        pass
    m = _JSON.search(text)
    if not m:
        raise ValueError("no JSON object in the reply")
    v = json.loads(m.group(0))
    if not isinstance(v, dict):
        raise ValueError("the reply's JSON is not an object")
    return v


def ask_json(chat: Chat, system: str, user: str, model: type[T], *, max_tokens: int = 500,
             temperature: float = 0.7, seed: Optional[int] = None, retries: int = 1) -> T:
    """Ask for one JSON object and validate it. Retries once with the validation problem; then gives up."""
    schema = json.dumps(model.model_json_schema(), separators=(",", ":"))
    sys = f"{system}\n\n{NOTICE}\nAnswer with one JSON object only, matching this JSON schema: {schema}"
    prompt, last = user, ""
    for _ in range(retries + 1):
        reply = chat.complete(sys, prompt, max_tokens=max_tokens, temperature=temperature, seed=seed, json_mode=True)
        try:
            return model.model_validate(extract_json(reply))
        except (ValueError, ValidationError) as e:
            last = str(e)[:300]
            prompt = f"{user}\n\nYour last answer could not be used ({last}). Reply with the JSON object only."
    raise ModelUnusable(f"{model.__name__}: {last}")
