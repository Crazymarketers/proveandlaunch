# SPDX-License-Identifier: Apache-2.0
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

TOKEN = "t" * 40
TENANT = "11111111-1111-4111-8111-111111111111"
OTHER_TENANT = "22222222-2222-4222-8222-222222222222"
REAL_KEY = "sk-real-provider-key-0000"


class FakeClock:
    def __init__(self):
        self.now = 1_000_000.0

    def __call__(self):
        return self.now


@pytest.fixture
def pinned(tmp_path):
    p = tmp_path / "PINNED"
    p.write_text("url=https://github.com/example/engine\ntag=v1\ncommit=" + "a" * 40 + "\n")
    return p


@pytest.fixture(autouse=True)
def no_proxy(monkeypatch):
    # respx intercepts direct connections only; keep the gateway's upstream calls off any egress proxy in tests.
    for var in ("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"):
        monkeypatch.delenv(var, raising=False)


@pytest.fixture
def make_client(pinned, monkeypatch):
    from fastapi.testclient import TestClient

    from engine_service import Settings, create_app
    import sample_scenarios

    clients = []

    def _make(mode="live", clock=None, grace=1.0, **env):
        settings = Settings(service_token=TOKEN, llm_mode=mode, llm_api_key=REAL_KEY if mode == "live" else "",
                            llm_base_url="https://llm.example.test/v1", llm_model="test-model",
                            llm_embedding_model="test-embed", run_max_tokens_default=20000, log_level="INFO",
                            extra=env)
        app = create_app("test", sample_scenarios.SCENARIOS, pinned, "https://example.test/src",
                         settings=settings, gateway_port=0, clock=clock or FakeClock(), stop_grace_seconds=grace)
        c = TestClient(app)
        c.__enter__()
        clients.append(c)
        return c

    yield _make
    for c in clients:
        c.__exit__(None, None, None)


def auth(tenant=TENANT):
    return {"Authorization": f"Bearer {TOKEN}", "X-Tenant-Id": tenant}
