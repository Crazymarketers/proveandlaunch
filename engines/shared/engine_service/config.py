# SPDX-License-Identifier: Apache-2.0
"""Service settings, read once from environment variables (Twelve-Factor). Secrets never appear in repr."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Mapping

MODES = ("mock", "local", "live")
DEFAULT_LOCAL_URL = "http://ollama:11434/v1"
DEFAULT_LOCAL_MODEL = "qwen2.5:0.5b"


class ConfigError(Exception):
    pass


@dataclass(frozen=True, kw_only=True)
class Settings:
    service_token: str = field(repr=False)
    llm_mode: str = "mock"
    llm_api_key: str = field(default="", repr=False)
    llm_base_url: str = ""
    llm_model: str = "mock-model"
    llm_embedding_model: str = "mock-embedding"
    run_max_tokens_default: int = 20000
    log_level: str = "INFO"
    extra: Mapping[str, str] = field(default_factory=dict, repr=False)

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Settings":
        env = os.environ if env is None else env
        token = env.get("ENGINE_SERVICE_TOKEN", "")
        if len(token) < 32:
            raise ConfigError("ENGINE_SERVICE_TOKEN must be set and at least 32 characters")
        mode = env.get("LLM_MODE", "mock").strip().lower()
        if mode not in MODES:
            raise ConfigError(f"LLM_MODE must be one of {', '.join(MODES)}")
        key = env.get("LLM_API_KEY", "")
        base = env.get("LLM_BASE_URL", "").rstrip("/")
        model = env.get("LLM_MODEL", "")
        if mode == "live":
            if not key:
                raise ConfigError("LLM_MODE=live needs LLM_API_KEY")
            if not base:
                raise ConfigError("LLM_MODE=live needs LLM_BASE_URL")
        if mode == "local":
            base = base or DEFAULT_LOCAL_URL
            model = model or DEFAULT_LOCAL_MODEL
            key = key or "local"
        try:
            max_tokens = int(env.get("RUN_MAX_TOKENS_DEFAULT", "20000"))
        except ValueError as e:
            raise ConfigError("RUN_MAX_TOKENS_DEFAULT must be a whole number") from e
        known = {"ENGINE_SERVICE_TOKEN", "LLM_MODE", "LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL",
                 "LLM_EMBEDDING_MODEL", "RUN_MAX_TOKENS_DEFAULT", "LOG_LEVEL"}
        extra = {k: v for k, v in env.items() if k.startswith(("ZEP_", "ENGINE_")) and k not in known}
        return cls(service_token=token, llm_mode=mode, llm_api_key=key, llm_base_url=base,
                   llm_model=model or ("mock-model" if mode == "mock" else "gpt-4o-mini"),
                   llm_embedding_model=env.get("LLM_EMBEDDING_MODEL", "") or (
                       "mock-embedding" if mode == "mock" else "text-embedding-3-small"),
                   run_max_tokens_default=max_tokens, log_level=env.get("LOG_LEVEL", "INFO"), extra=extra)
