# SPDX-License-Identifier: Apache-2.0
"""The media service over HTTP: auth, tenant isolation, parts in order, size cap, then a real analyse run."""
from __future__ import annotations

import time

import pytest
from fastapi.testclient import TestClient

from engine_service import Settings

TOKEN = "t" * 40
T1, T2 = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
H = {"authorization": f"Bearer {TOKEN}", "x-tenant-id": T1}


@pytest.fixture()
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("MEDIA_SCAN", "off")
    monkeypatch.setenv("ENGINE_PINNED_FILE", str(tmp_path / "PINNED"))
    (tmp_path / "PINNED").write_text("commit=own-code\n")
    import app as service
    with TestClient(service.build(Settings(service_token=TOKEN), gateway_port=0)) as c:
        yield c


def create(c, size, kind="video", mime="video/mp4"):
    r = c.post("/runs", headers=H, json={"tenant_id": T1, "scenario": "analyse", "start": False, "inputs": {"kind": kind, "mime": mime, "bytes": size}})
    assert r.status_code == 202, r.text
    return r.json()["run_id"]


def test_health_says_what_is_missing(client):
    h = client.get("/health").json()
    assert h["engine"] == "media" and h["status"] == "degraded"
    assert any("virus scan is off" in i for i in h["issues"]) and any("speech-to-text" in i for i in h["issues"])


def test_parts_need_the_token_and_the_right_business(client, media):
    rid = create(client, 10)
    assert client.put(f"/runs/{rid}/media/parts/0", content=b"x" * 10, headers={"x-tenant-id": T1}).status_code == 401
    assert client.put(f"/runs/{rid}/media/parts/0", content=b"x" * 10, headers={**H, "x-tenant-id": T2}).status_code == 404


def test_parts_in_order_and_never_more_than_declared(client):
    rid = create(client, 10)
    assert client.put(f"/runs/{rid}/media/parts/1", content=b"x", headers=H).status_code == 409
    assert client.put(f"/runs/{rid}/media/parts/0", content=b"x" * 11, headers=H).status_code == 413
    assert client.put(f"/runs/{rid}/media/parts/0", content=b"x" * 10, headers=H).status_code == 201


def test_a_real_video_analysed_over_http(client, media):
    data = media["ad.mp4"].read_bytes()
    rid = create(client, len(data))
    assert client.put(f"/runs/{rid}/media/parts/0", content=data, headers=H).status_code == 201
    assert client.post(f"/runs/{rid}/start", headers=H).status_code == 202
    assert client.put(f"/runs/{rid}/media/parts/0", content=data, headers=H).status_code == 409  # no files after start
    for _ in range(120):
        body = client.get(f"/runs/{rid}", headers=H).json()
        if body["status"] in ("succeeded", "failed", "stopped", "cancelled"):
            break
        time.sleep(0.5)
    assert body["status"] == "succeeded", body
    r = body["result"]
    assert r["status"] == "ready" and r["kind"] == "video" and len(r["scene_cuts"]) == 2 and r["frames"]
    assert r["analysed_by"]["scanner"] == "off"


def test_spoken_turns_use_the_parts_route_and_briefs_do_not(client, media):
    data = media["tone.mp3"].read_bytes()
    r = client.post("/runs", headers=H, json={"tenant_id": T1, "scenario": "transcribe", "start": False, "inputs": {"mime": "audio/mpeg", "bytes": len(data)}})
    assert r.status_code == 202, r.text
    assert client.put(f"/runs/{r.json()['run_id']}/media/parts/0", content=data, headers=H).status_code == 201
    too_big = client.post("/runs", headers=H, json={"tenant_id": T1, "scenario": "transcribe", "start": False, "inputs": {"mime": "audio/mpeg", "bytes": 11 * 1024 * 1024}})
    assert too_big.status_code == 422
    b = client.post("/runs", headers=H, json={"tenant_id": T1, "scenario": "brief", "start": False, "inputs": {"description": "We sell things."}})
    assert b.status_code == 202, b.text
    assert client.put(f"/runs/{b.json()['run_id']}/media/parts/0", content=b"x", headers=H).status_code == 404
