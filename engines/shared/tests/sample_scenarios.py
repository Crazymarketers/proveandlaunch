# SPDX-License-Identifier: Apache-2.0
"""Scenarios used only by the shared kit's tests. Module level so spawned child processes can import them."""
import time

import httpx
from pydantic import BaseModel, Field

from engine_service import RunContext, ScenarioSpec


class SampleInputs(BaseModel):
    calls: int = Field(default=1, ge=0, le=10)
    text: str = Field(default="hi", max_length=1000)
    stream: bool = False


def _chat(ctx: RunContext, text: str, stream: bool = False) -> httpx.Response:
    body = {"model": ctx.llm_model, "messages": [{"role": "user", "content": text}]}
    if stream:
        body["stream"] = True
    return httpx.post(f"{ctx.llm_base_url}/chat/completions", json=body,
                      headers={"Authorization": f"Bearer {ctx.llm_api_key}"}, timeout=30)


def echo(inputs: SampleInputs, ctx: RunContext) -> dict:
    replies = []
    for i in range(inputs.calls):
        ctx.report_phase(f"call_{i}")
        r = _chat(ctx, inputs.text, inputs.stream)
        if r.status_code != 200:
            raise RuntimeError(f"llm call failed {r.status_code}")
        replies.append(r.text if inputs.stream else r.json()["choices"][0]["message"]["content"])
        ctx.save_partial({"done": i + 1})
    return {"replies": replies}


def cooperative(inputs: SampleInputs, ctx: RunContext) -> dict:
    ctx.report_phase("waiting")
    ctx.save_partial({"stage": 1})
    while not ctx.should_stop():
        time.sleep(0.05)
    return ctx.last_partial()


def hang(inputs: SampleInputs, ctx: RunContext) -> dict:
    ctx.save_partial({"stage": 1})
    time.sleep(120)
    return {"never": True}


def boom(inputs: SampleInputs, ctx: RunContext) -> dict:
    raise RuntimeError("internal detail sk-should-not-leak")


def list_assets(inputs: SampleInputs, ctx: RunContext) -> dict:
    return {"assets": [[a.n, a.content_type, a.path.stat().st_size] for a in ctx.assets]}


SCENARIOS = {name: ScenarioSpec(run=fn, inputs=SampleInputs)
             for name, fn in {"echo": echo, "cooperative": cooperative, "hang": hang,
                              "boom": boom, "list_assets": list_assets}.items()}


def env_probe(inputs: SampleInputs, ctx: RunContext) -> dict:
    import os
    return {"seen": sorted(k for k in ("LLM_API_KEY", "ENGINE_SERVICE_TOKEN", "OPENAI_API_KEY") if k in os.environ)}


SCENARIOS["env_probe"] = ScenarioSpec(run=env_probe, inputs=SampleInputs)


def parent_environ(inputs: SampleInputs, ctx: RunContext) -> dict:
    import os
    try:
        data = open(f"/proc/{os.getppid()}/environ", "rb").read()
    except OSError as e:
        return {"readable": False, "error": type(e).__name__}
    return {"readable": True, "has_key": b"sk-real-provider-key" in data, "has_token": b"t" * 40 in data}


def garbage_message(inputs: SampleInputs, ctx: RunContext) -> dict:
    ctx._conn.send_bytes(b"not a pickle at all")
    time.sleep(1)
    return {"never": True}


def nan_result(inputs: SampleInputs, ctx: RunContext) -> dict:
    return {"average": float("nan")}


def object_result(inputs: SampleInputs, ctx: RunContext) -> dict:
    import datetime
    return {"when": datetime.datetime(2026, 1, 1)}


def show_key(inputs: SampleInputs, ctx: RunContext) -> dict:
    return {"key": ctx.llm_api_key}


def orphan(inputs: SampleInputs, ctx: RunContext) -> dict:
    import subprocess
    p = subprocess.Popen(["sleep", "60"], start_new_session=False)
    return {"pid": p.pid}


def orphan_hang(inputs: SampleInputs, ctx: RunContext) -> dict:
    import subprocess
    p = subprocess.Popen(["sleep", "60"])
    ctx.save_partial({"pid": p.pid})
    time.sleep(120)
    return {"never": True}


for _fn in (parent_environ, garbage_message, nan_result, object_result, show_key, orphan, orphan_hang):
    SCENARIOS[_fn.__name__] = ScenarioSpec(run=_fn, inputs=SampleInputs)


def show_model(inputs: SampleInputs, ctx: RunContext) -> dict:
    return {"model": ctx.llm_model, "embedding_model": ctx.embedding_model}


SCENARIOS["show_model"] = ScenarioSpec(run=show_model, inputs=SampleInputs)
