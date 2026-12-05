# SPDX-License-Identifier: Apache-2.0
import pytest

from engine_service import ConfigError, Settings


def test_settings_requires_token():
    with pytest.raises(ConfigError):
        Settings.from_env({"LLM_MODE": "mock"})
    with pytest.raises(ConfigError):
        Settings.from_env({"ENGINE_SERVICE_TOKEN": "short", "LLM_MODE": "mock"})


def test_settings_live_requires_key():
    with pytest.raises(ConfigError):
        Settings.from_env({"ENGINE_SERVICE_TOKEN": "x" * 32, "LLM_MODE": "live", "LLM_BASE_URL": "https://a/v1"})
    s = Settings.from_env({"ENGINE_SERVICE_TOKEN": "x" * 32, "LLM_MODE": "live", "LLM_API_KEY": "k",
                           "LLM_BASE_URL": "https://a/v1", "LLM_MODEL": "m"})
    assert s.llm_mode == "live" and s.run_max_tokens_default == 20000


def test_settings_defaults_to_mock_and_rejects_unknown_mode():
    assert Settings.from_env({"ENGINE_SERVICE_TOKEN": "x" * 32}).llm_mode == "mock"
    with pytest.raises(ConfigError):
        Settings.from_env({"ENGINE_SERVICE_TOKEN": "x" * 32, "LLM_MODE": "cloud"})


def test_settings_repr_hides_secrets():
    s = Settings.from_env({"ENGINE_SERVICE_TOKEN": "x" * 32, "LLM_MODE": "live", "LLM_API_KEY": "sk-abc",
                           "LLM_BASE_URL": "https://a/v1"})
    assert "sk-abc" not in repr(s) and "x" * 32 not in repr(s)


def test_settings_app_mode_needs_no_key():
    s = Settings.from_env({"ENGINE_SERVICE_TOKEN": "x" * 32, "LLM_MODE": "app"})
    assert s.llm_mode == "app" and s.llm_api_key == ""
