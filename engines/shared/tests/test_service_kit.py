# SPDX-License-Identifier: Apache-2.0
import json
from pathlib import Path
import time

import httpx
import pytest
import respx

from conftest import OTHER_TENANT, REAL_KEY, TENANT, TOKEN, FakeClock, auth

UPSTREAM = "https://llm.example.test/v1/chat/completions"
FINAL = {"succeeded", "failed", "stopped", "cancelled"}


def chat_reply(prompt=100, completion=20, content="hello"):
    return httpx.Response(200, json={"id": "x", "object": "chat.completion", "model": "test-model",
                                     "choices": [{"index": 0, "message": {"role": "assistant", "content": content},
                                                  "finish_reason": "stop"}],
                                     "usage": {"prompt_tokens": prompt, "completion_tokens": completion,
                                               "total_tokens": prompt + completion}})


def start(client, scenario, inputs=None, limits=None, start=True, tenant=TENANT):
    body = {"tenant_id": tenant, "scenario": scenario, "inputs": inputs or {}, "start": start}
    if limits:
        body["limits"] = limits
    return client.post("/runs", json=body, headers=auth(tenant))


def wait(client, run_id, statuses=FINAL, timeout=20.0, tenant=TENANT):
    end = time.time() + timeout
    while time.time() < end:
        body = client.get(f"/runs/{run_id}", headers=auth(tenant)).json()
        if body.get("status") in statuses:
            return body
        time.sleep(0.1)
    raise AssertionError(f"run {run_id} never reached {statuses}: {body}")


def test_health_open_and_has_no_secrets(make_client):
    c = make_client()
    r = c.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"status", "engine", "version", "upstream_commit", "llm_mode", "source_url", "issues"}
    assert body["upstream_commit"] == "a" * 40 and body["status"] == "ok" and body["issues"] == []
    assert TOKEN not in r.text and REAL_KEY not in r.text and "llm.example.test" not in r.text


def test_runs_require_bearer(make_client):
    c = make_client()
    body = {"tenant_id": TENANT, "scenario": "echo", "inputs": {}}
    assert c.post("/runs", json=body).status_code == 401
    assert c.post("/runs", json=body, headers={"Authorization": "Bearer wrong"}).status_code == 401


def test_post_run_validates_and_caps_body(make_client):
    c = make_client()
    assert start(c, "nope").status_code == 422
    assert start(c, "echo", {"calls": 99}).status_code == 422
    assert c.post("/runs", json={"tenant_id": "not-a-uuid", "scenario": "echo"}, headers=auth()).status_code == 422
    big = {"tenant_id": TENANT, "scenario": "echo", "inputs": {"text": "x" * 300_000}}
    assert c.post("/runs", content=json.dumps(big), headers={**auth(), "Content-Type": "application/json"}).status_code == 413


def test_second_run_gets_429_with_retry_after(make_client):
    c = make_client()
    first = start(c, "cooperative")
    assert first.status_code == 202
    second = start(c, "cooperative")
    assert second.status_code == 429 and second.headers["Retry-After"] == "30"
    c.post(f"/runs/{first.json()['run_id']}/cancel", headers=auth())
    wait(c, first.json()["run_id"])


def test_get_run_other_tenant_is_404(make_client):
    c = make_client("mock")
    rid = start(c, "echo").json()["run_id"]
    wait(c, rid)
    assert c.get(f"/runs/{rid}", headers=auth(OTHER_TENANT)).status_code == 404
    assert c.get("/runs/00000000-0000-4000-8000-000000000000", headers=auth()).status_code == 404


def test_tenant_header_required_on_all_run_routes(make_client):
    c = make_client("mock")
    rid = start(c, "echo", start=False).json()["run_id"]
    bare = {"Authorization": f"Bearer {TOKEN}"}
    for headers in (bare, auth(OTHER_TENANT)):
        assert c.get(f"/runs/{rid}", headers=headers).status_code == 404
        assert c.post(f"/runs/{rid}/start", headers=headers).status_code == 404
        assert c.post(f"/runs/{rid}/cancel", headers=headers).status_code == 404
        assert c.put(f"/runs/{rid}/assets/0", content=b"\x89PNG\r\n\x1a\n" + b"0" * 10,
                     headers={**headers, "Content-Type": "image/png"}).status_code == 404


@respx.mock
def test_usage_counted_from_provider_usage(make_client, capfd):
    route = respx.post(UPSTREAM).mock(side_effect=[chat_reply(), chat_reply()])
    c = make_client("live")
    rid = start(c, "echo", {"calls": 2, "text": "SECRET-PROMPT-TEXT"}).json()["run_id"]
    body = wait(c, rid)
    assert body["status"] == "succeeded", body
    assert body["usage"] == {"prompt_tokens": 200, "completion_tokens": 40, "total_tokens": 240,
                             "llm_calls": 2, "estimated": False}
    assert route.calls[0].request.headers["Authorization"] == f"Bearer {REAL_KEY}"
    out = capfd.readouterr().out
    lines = [json.loads(l) for l in out.splitlines() if l.startswith("{")]
    usage = [l for l in lines if l.get("event") == "llm.usage"]
    finished = [l for l in lines if l.get("event") == "run.finished"]
    assert len(usage) == 2 and len(finished) == 1
    assert usage[0]["tenant_id"] == TENANT and usage[0]["run_id"] == rid and usage[0]["engine"] == "test"
    assert finished[0]["total_tokens"] == 240 and finished[0]["status"] == "succeeded"
    assert "SECRET-PROMPT-TEXT" not in out and REAL_KEY not in out


@respx.mock
def test_stream_without_usage_is_estimated(make_client):
    sse = ('data: {"choices":[{"index":0,"delta":{"content":"hello there friend"}}]}\n\n'
           'data: [DONE]\n\n')
    respx.post(UPSTREAM).mock(return_value=httpx.Response(200, text=sse, headers={"Content-Type": "text/event-stream"}))
    c = make_client("live")
    rid = start(c, "echo", {"calls": 1, "stream": True, "text": "count these words please"}).json()["run_id"]
    body = wait(c, rid)
    assert body["status"] == "succeeded", body
    assert body["usage"]["estimated"] is True and body["usage"]["total_tokens"] > 0
    assert "hello there friend" in body["result"]["replies"][0]


@respx.mock
def test_max_tokens_stops_run(make_client):
    respx.post(UPSTREAM).mock(side_effect=[chat_reply(), chat_reply(), chat_reply()])
    c = make_client("live")
    rid = start(c, "echo", {"calls": 3}, limits={"max_tokens": 150, "max_seconds": 30}).json()["run_id"]
    body = wait(c, rid)
    assert body["status"] == "stopped", body
    assert body["usage"]["llm_calls"] == 2 and body["usage"]["total_tokens"] == 240
    assert body["partial"] is True and body["result"] == {"done": 2}


def test_hung_run_is_killed_and_slot_freed(make_client):
    c = make_client("mock", grace=1.0)
    rid = start(c, "hang", limits={"max_tokens": 1000, "max_seconds": 1}).json()["run_id"]
    t0 = time.time()
    body = wait(c, rid, timeout=12)
    assert body["status"] == "stopped" and time.time() - t0 < 12
    assert body["partial"] is True and body["result"] == {"stage": 1}
    assert start(c, "echo").status_code == 202


@respx.mock
def test_upstream_error_keeps_usage_and_hides_details(make_client):
    respx.post(UPSTREAM).mock(side_effect=[chat_reply(), httpx.Response(500, text="provider exploded at llm.example.test")])
    c = make_client("live")
    r = start(c, "echo", {"calls": 2})
    body = wait(c, r.json()["run_id"])
    assert body["status"] == "failed"
    assert body["usage"]["total_tokens"] == 120 and body["usage"]["llm_calls"] == 1
    assert body["error"] == "scenario_failed" and body["partial"] is True and body["result"] == {"done": 1}
    text = json.dumps(body)
    assert REAL_KEY not in text and "llm.example.test" not in text and "exploded" not in text


def test_gateway_rejects_wrong_internal_key(make_client):
    c = make_client("mock")
    base = c.app.state.gateway_url
    r = httpx.post(f"{base}/chat/completions", json={"model": "m", "messages": []},
                   headers={"Authorization": "Bearer wrong"})
    assert r.status_code == 401
    assert c.app.state.gateway_host == "127.0.0.1"


@respx.mock
def test_mock_mode_never_calls_upstream(make_client):
    c = make_client("mock")
    rid = start(c, "echo", {"calls": 2}).json()["run_id"]
    body = wait(c, rid)
    assert body["status"] == "succeeded" and body["result"] == {"replies": ["OK", "OK"]}
    assert body["usage"]["llm_calls"] == 2
    assert len(respx.calls) == 0


def test_mock_embeddings(make_client):
    c = make_client("mock")
    base = c.app.state.gateway_url
    no_run = httpx.post(f"{base}/embeddings", json={"model": "e", "input": "a"}, headers={"Authorization": "Bearer gw-x"})
    assert no_run.status_code == 401  # the gateway only serves a running run's own key
    rid = start(c, "cooperative").json()["run_id"]
    wait(c, rid, statuses={"running"})
    key = c.app.state.registry.runs[rid].gateway_key
    r = httpx.post(f"{base}/embeddings", json={"model": "e", "input": ["a", "b"]}, headers={"Authorization": f"Bearer {key}"})
    assert r.status_code == 200 and len(r.json()["data"]) == 2 and len(r.json()["data"][0]["embedding"]) == 1536
    c.post(f"/runs/{rid}/cancel", headers=auth())
    assert wait(c, rid)["usage"]["llm_calls"] == 1


def test_results_expire_after_24h(make_client):
    clock = FakeClock()
    c = make_client("mock", clock=clock)
    rid = start(c, "echo").json()["run_id"]
    wait(c, rid)
    clock.now += 23 * 3600
    assert c.get(f"/runs/{rid}", headers=auth()).status_code == 200
    clock.now += 2 * 3600
    assert c.get(f"/runs/{rid}", headers=auth()).status_code == 404


def test_created_run_waits_for_start(make_client):
    c = make_client("mock")
    a = start(c, "echo", start=False)
    b = start(c, "echo", start=False)
    assert a.status_code == 202 and b.status_code == 202
    rid = a.json()["run_id"]
    assert c.get(f"/runs/{rid}", headers=auth()).json()["status"] == "created"
    assert c.post(f"/runs/{rid}/start", headers=auth()).status_code == 202
    assert c.post(f"/runs/{rid}/start", headers=auth()).status_code == 409
    assert wait(c, rid)["status"] == "succeeded"


def test_created_run_expires_after_1h(make_client):
    clock = FakeClock()
    c = make_client("mock", clock=clock)
    rid = start(c, "echo", start=False).json()["run_id"]
    clock.now += 3601
    assert c.get(f"/runs/{rid}", headers=auth()).status_code == 404


PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 100
JPEG = b"\xff\xd8\xff\xe0" + b"\0" * 100
WEBP = b"RIFF\x00\x00\x00\x00WEBP" + b"\0" * 100


def test_assets_upload_rules(make_client):
    c = make_client("mock")
    rid = start(c, "list_assets", start=False).json()["run_id"]
    put = lambda n, data, ct: c.put(f"/runs/{rid}/assets/{n}", content=data, headers={**auth(), "Content-Type": ct})
    assert put(0, PNG, "image/png").status_code == 201
    assert put(1, JPEG, "image/jpeg").status_code == 201
    assert put(2, WEBP, "image/webp").status_code == 201
    assert put(3, b"\0" * (9 * 1024 * 1024), "image/png").status_code == 413
    assert put(3, b"MZ\x90\x00" + b"\0" * 100, "image/png").status_code == 415
    assert put(3, PNG, "application/pdf").status_code == 415
    assert put(20, PNG, "image/png").status_code == 404
    assert put(19, PNG, "image/png").status_code == 201
    c.post(f"/runs/{rid}/start", headers=auth())
    assert put(4, PNG, "image/png").status_code == 409
    body = wait(c, rid)
    assert body["result"]["assets"] == [[0, "image/png", len(PNG)], [1, "image/jpeg", len(JPEG)],
                                        [2, "image/webp", len(WEBP)], [19, "image/png", len(PNG)]]


def test_assets_total_cap_per_run(make_client):
    c = make_client("mock")
    rid = start(c, "list_assets", start=False).json()["run_id"]
    chunk = b"\x89PNG\r\n\x1a\n" + b"\0" * (8 * 1024 * 1024 - 8)
    codes = [c.put(f"/runs/{rid}/assets/{n}", content=chunk, headers={**auth(), "Content-Type": "image/png"}).status_code
             for n in range(9)]
    assert codes[:8] == [201] * 8 and codes[8] == 413


def test_cancel_running_returns_partial(make_client):
    c = make_client("mock")
    rid = start(c, "cooperative").json()["run_id"]
    wait(c, rid, statuses={"running"})
    time.sleep(0.5)
    assert c.post(f"/runs/{rid}/cancel", headers=auth()).status_code == 202
    body = wait(c, rid)
    assert body["status"] == "cancelled" and body["partial"] is True and body["result"] == {"stage": 1}
    assert c.post(f"/runs/{rid}/cancel", headers=auth()).status_code == 200


def test_cancel_created_run(make_client):
    c = make_client("mock")
    rid = start(c, "echo", start=False).json()["run_id"]
    assert c.post(f"/runs/{rid}/cancel", headers=auth()).status_code == 202
    assert c.get(f"/runs/{rid}", headers=auth()).json()["status"] == "cancelled"
    assert c.post(f"/runs/{rid}/start", headers=auth()).status_code == 409


def test_killed_child_keeps_last_partial(make_client):
    c = make_client("mock", grace=0.5)
    rid = start(c, "hang", limits={"max_tokens": 100, "max_seconds": 1}).json()["run_id"]
    body = wait(c, rid, timeout=10)
    assert body["status"] == "stopped" and body["result"] == {"stage": 1} and body["partial"] is True


def test_phase_reported(make_client):
    c = make_client("mock")
    rid = start(c, "cooperative").json()["run_id"]
    end = time.time() + 10
    while time.time() < end and c.get(f"/runs/{rid}", headers=auth()).json()["phase"] != "waiting":
        time.sleep(0.05)
    assert c.get(f"/runs/{rid}", headers=auth()).json()["phase"] == "waiting"
    c.post(f"/runs/{rid}/cancel", headers=auth())
    wait(c, rid)


def test_scenario_exception_hides_traceback(make_client, capfd):
    c = make_client("mock")
    rid = start(c, "boom").json()["run_id"]
    body = wait(c, rid)
    assert body["status"] == "failed" and body["error"] == "scenario_failed" and body["partial"] is False
    assert "sk-should-not-leak" not in json.dumps(body) and "Traceback" not in json.dumps(body)
    assert "RuntimeError" in capfd.readouterr().out


def test_child_process_never_sees_service_secrets(make_client, monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", REAL_KEY)
    monkeypatch.setenv("ENGINE_SERVICE_TOKEN", TOKEN)
    monkeypatch.setenv("OPENAI_API_KEY", REAL_KEY)
    c = make_client("mock")
    body = wait(c, start(c, "env_probe").json()["run_id"])
    assert body["status"] == "succeeded" and body["result"] == {"seen": []}


# ---- final review fixes ------------------------------------------------------------------------

def _drop_to_nobody():
    import os
    if os.getuid() == 0:
        os.setgid(65534)
        os.setuid(65534)


def test_child_cannot_read_parent_environ(pinned):
    """The service runs as one non-root user; run code must not read the secrets the service started with."""
    import os
    import shutil
    import subprocess
    import sys
    import tempfile
    tmp_path = Path(tempfile.mkdtemp(prefix="probe-", dir="/tmp"))
    pinned_copy = tmp_path / "PINNED"
    pinned_copy.write_text(pinned.read_text())
    os.chmod(tmp_path, 0o755)
    os.chmod(pinned_copy, 0o644)
    env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
    env.update(ENGINE_SERVICE_TOKEN=TOKEN, LLM_MODE="mock", LLM_API_KEY=REAL_KEY, HOME=str(tmp_path),
               TMPDIR=str(tmp_path))
    script = Path(__file__).resolve().parent / "run_parent_probe.py"
    out = subprocess.run([sys.executable, str(script), str(pinned_copy)], env=env, capture_output=True, text=True,
                         timeout=60, preexec_fn=_drop_to_nobody, cwd=tmp_path)
    shutil.rmtree(tmp_path, ignore_errors=True)
    assert out.returncode == 0, out.stderr[-2000:]
    body = json.loads(out.stdout.strip().splitlines()[-1])
    assert body["status"] == "succeeded", body
    assert body["result"]["readable"] is False or (not body["result"]["has_key"] and not body["result"]["has_token"])


def test_service_drops_secrets_from_its_own_environment(make_client, monkeypatch):
    import os
    monkeypatch.setenv("LLM_API_KEY", REAL_KEY)
    monkeypatch.setenv("ENGINE_SERVICE_TOKEN", TOKEN)
    make_client("mock")
    assert "LLM_API_KEY" not in os.environ and "ENGINE_SERVICE_TOKEN" not in os.environ


def test_garbage_from_child_fails_run_and_frees_slot(make_client):
    c = make_client("mock")
    body = wait(c, start(c, "garbage_message").json()["run_id"])
    assert body["status"] == "failed" and body["error"] == "scenario_failed"
    assert wait(c, start(c, "echo").json()["run_id"])["status"] == "succeeded"


def test_process_start_failure_fails_run_and_frees_slot(make_client, monkeypatch):
    c = make_client("mock")
    registry = c.app.state.registry
    real = registry._mp

    class Broken:
        Pipe = staticmethod(real.Pipe)
        Event = staticmethod(real.Event)

        @staticmethod
        def Process(*a, **k):
            raise OSError("EMFILE")

    monkeypatch.setattr(registry, "_mp", Broken)
    body = wait(c, start(c, "echo").json()["run_id"])
    assert body["status"] == "failed" and body["error"] == "scenario_failed"
    monkeypatch.setattr(registry, "_mp", real)
    assert wait(c, start(c, "echo").json()["run_id"])["status"] == "succeeded"


def test_nan_result_fails_cleanly_and_stays_readable(make_client):
    c = make_client("mock")
    rid = start(c, "nan_result").json()["run_id"]
    body = wait(c, rid)
    assert body["status"] == "failed" and body["error"] == "scenario_failed"
    assert c.get(f"/runs/{rid}", headers=auth()).status_code == 200


def test_non_json_result_fails_cleanly(make_client):
    c = make_client("mock")
    rid = start(c, "object_result").json()["run_id"]
    assert wait(c, rid)["status"] == "failed"


def test_each_run_gets_its_own_gateway_key(make_client):
    c = make_client("mock")
    first = wait(c, start(c, "show_key").json()["run_id"])
    old_key = first["result"]["key"]
    rid = start(c, "cooperative").json()["run_id"]
    wait(c, rid, statuses={"running"})
    r = httpx.post(f"{c.app.state.gateway_url}/chat/completions", json={"model": "m", "messages": []},
                   headers={"Authorization": f"Bearer {old_key}"})
    assert r.status_code == 401
    c.post(f"/runs/{rid}/cancel", headers=auth())
    assert wait(c, rid)["usage"]["llm_calls"] == 0


def _alive(pid: int) -> bool:
    try:
        state = Path(f"/proc/{pid}/status").read_text()
    except FileNotFoundError:
        return False
    return "\nState:\tZ" not in state


def test_leftover_processes_are_killed_after_success(make_client):
    c = make_client("mock")
    body = wait(c, start(c, "orphan").json()["run_id"])
    assert body["status"] == "succeeded"
    time.sleep(0.3)
    assert not _alive(body["result"]["pid"])


def test_leftover_processes_are_killed_on_stop(make_client):
    c = make_client("mock", grace=0.5)
    rid = start(c, "orphan_hang", limits={"max_seconds": 1}).json()["run_id"]
    body = wait(c, rid, timeout=12)
    assert body["status"] == "stopped" and body["result"]["pid"]
    time.sleep(0.3)
    assert not _alive(body["result"]["pid"])


# ---- model credentials sent by the app with each run (LLM_MODE=app) ------------------------------

APP_KEY = "sk-from-the-console-1234"
APP_LLM = {"base_url": "https://models.example.test/v1", "api_key": APP_KEY, "model": "console-model",
           "embedding_model": "console-embed"}


def start_with(client, scenario, llm, inputs=None, limits=None):
    body = {"tenant_id": TENANT, "scenario": scenario, "inputs": inputs or {}, "llm": llm}
    if limits:
        body["limits"] = limits
    return client.post("/runs", json=body, headers=auth())


@respx.mock
def test_app_mode_uses_the_runs_own_credentials(make_client, capfd):
    route = respx.post("https://models.example.test/v1/chat/completions").mock(return_value=chat_reply())
    c = make_client("app")
    assert c.get("/health").json()["llm_mode"] == "app"
    r = start_with(c, "echo", APP_LLM, {"calls": 1})
    assert r.status_code == 202, r.text
    body = wait(c, r.json()["run_id"])
    assert body["status"] == "succeeded", body
    sent = route.calls[0].request
    assert sent.headers["Authorization"] == f"Bearer {APP_KEY}"
    assert json.loads(sent.content)["model"] == "console-model"
    assert body["usage"]["total_tokens"] == 120
    assert APP_KEY not in json.dumps(body) and APP_KEY not in capfd.readouterr().out
    assert c.app.state.registry.runs[r.json()["run_id"]].llm is None  # dropped once the run ends


def test_app_mode_refuses_a_run_without_credentials(make_client):
    c = make_client("app")
    r = start(c, "echo")
    assert r.status_code == 422 and r.json()["error"] == "llm_not_configured"


def test_other_modes_refuse_credentials_from_the_app(make_client):
    c = make_client("mock")
    r = start_with(c, "echo", APP_LLM)
    assert r.status_code == 422 and r.json()["error"] == "credentials_not_accepted"


def test_app_credentials_are_validated(make_client):
    c = make_client("app")
    for bad in ({**APP_LLM, "base_url": "http://models.example.test/v1"},
                {**APP_LLM, "base_url": "https://user:pw@models.example.test/v1"},
                {**APP_LLM, "api_key": "short"},
                {**APP_LLM, "model": ""}):
        r = start_with(c, "echo", bad)
        assert r.status_code == 422, (bad, r.text)
        assert APP_KEY not in r.text


def test_app_credentials_can_wait_for_start(make_client):
    c = make_client("app")
    body = {"tenant_id": TENANT, "scenario": "show_model", "inputs": {}, "llm": APP_LLM, "start": False}
    rid = c.post("/runs", json=body, headers=auth()).json()["run_id"]
    assert c.post(f"/runs/{rid}/start", headers=auth()).status_code == 202
    assert wait(c, rid)["result"] == {"model": "console-model", "embedding_model": "console-embed"}


@respx.mock
def test_a_busy_provider_is_asked_again_instead_of_losing_the_run(make_client, monkeypatch):
    """One rate-limit answer used to end a run that had already made (and been charged for) hundreds of calls."""
    monkeypatch.setattr("engine_service.gateway.RETRY_WAITS", (0.01, 0.01))
    route = respx.post(UPSTREAM).mock(side_effect=[chat_reply(), httpx.Response(429, headers={"Retry-After": "0"}),
                                                   httpx.Response(503), chat_reply()])
    c = make_client("live")
    body = wait(c, start(c, "echo", {"calls": 2}).json()["run_id"])
    assert body["status"] == "succeeded", body
    assert body["usage"]["llm_calls"] == 2 and route.call_count == 4  # only answered calls are counted as used


@respx.mock
def test_a_provider_that_stays_busy_fails_the_run_after_a_few_tries(make_client, monkeypatch):
    monkeypatch.setattr("engine_service.gateway.RETRY_WAITS", (0.01, 0.01))
    route = respx.post(UPSTREAM).mock(return_value=httpx.Response(429))
    c = make_client("live")
    body = wait(c, start(c, "echo", {"calls": 1}).json()["run_id"])
    assert body["status"] == "failed" and route.call_count == 3


@respx.mock
def test_an_answer_lost_on_the_way_is_not_asked_for_again(make_client, monkeypatch):
    """A 502 comes from a proxy, perhaps after the model finished: asking again could pay twice outside the budget."""
    monkeypatch.setattr("engine_service.gateway.RETRY_WAITS", (0.01, 0.01))
    route = respx.post(UPSTREAM).mock(return_value=httpx.Response(502))
    c = make_client("live")
    assert wait(c, start(c, "echo", {"calls": 1}).json()["run_id"])["status"] == "failed" and route.call_count == 1


def test_retry_waits_follow_the_provider_but_never_for_long():
    from engine_service.gateway import retry_wait
    assert retry_wait(httpx.Response(429, headers={"Retry-After": "7"}), 2.0) == 7
    assert retry_wait(httpx.Response(429, headers={"Retry-After": "3600"}), 2.0) == 30
    assert retry_wait(httpx.Response(429, headers={"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"}), 2.0) == 2.0
    assert retry_wait(httpx.Response(503), 2.0) == 2.0
