# SPDX-License-Identifier: Apache-2.0
"""The scenarios' own chat client: a spent budget and a busy provider both answer 429, and mean different things."""
import httpx
import pytest

from engine_service.research.llm import BudgetSpent, GatewayChat
from engine_service.testing import fake_context


def chat_answering(code: str) -> GatewayChat:
    ctx = fake_context()
    chat = GatewayChat(ctx)
    ctx.close()
    chat._client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(429, json={"error": {"code": code}})))
    return chat


def test_only_our_own_refusal_means_the_budget_is_spent():
    with pytest.raises(BudgetSpent):
        chat_answering("budget_exhausted").complete("s", "u")


def test_a_busy_provider_is_not_reported_as_a_spent_budget():
    with pytest.raises(httpx.HTTPStatusError):
        chat_answering("upstream_error").complete("s", "u")
