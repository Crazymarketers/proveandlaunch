# SPDX-License-Identifier: Apache-2.0
"""Local models (Ollama) need two allowances, found on the first real-model runs."""
import pytest

from engine_service.config import ConfigError, Settings
from engine_service.gateway import upstream_body

TOKEN = "t" * 40


def test_local_mode_drops_fields_ollama_rejects():
    body = {"model": "m", "messages": [], "reasoning_effort": "low", "verbosity": "low", "temperature": 0.2}
    assert upstream_body(body, "local") == {"model": "m", "messages": [], "temperature": 0.2}


@pytest.mark.parametrize("mode", ["live", "app"])
def test_hosted_modes_pass_the_body_through(mode):
    body = {"model": "m", "messages": [], "reasoning_effort": "low", "verbosity": "low"}
    assert upstream_body(body, mode) == body


def test_upstream_timeout_defaults_longer_for_local_models():
    assert Settings.from_env({"ENGINE_SERVICE_TOKEN": TOKEN}).upstream_timeout == 120
    assert Settings.from_env({"ENGINE_SERVICE_TOKEN": TOKEN, "LLM_MODE": "local"}).upstream_timeout == 600


def test_upstream_timeout_can_be_set_within_bounds():
    s = Settings.from_env({"ENGINE_SERVICE_TOKEN": TOKEN, "LLM_UPSTREAM_TIMEOUT": "300"})
    assert s.upstream_timeout == 300
    for bad in ("5", "5000", "soon"):
        with pytest.raises(ConfigError):
            Settings.from_env({"ENGINE_SERVICE_TOKEN": TOKEN, "LLM_UPSTREAM_TIMEOUT": bad})
