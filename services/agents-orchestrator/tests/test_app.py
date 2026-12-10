"""Tests for the department head planner service: auth, input checks, and the graph's plan."""

import os

import pytest
from fastapi.testclient import TestClient

os.environ["ORCHESTRATOR_TOKEN"] = "t" * 40

from app import app  # noqa: E402

client = TestClient(app)
AUTH = {"Authorization": "Bearer " + "t" * 40}
BODY = {
    "trigger": "daily",
    "industry": "Dental",
    "result": "Fill empty chairs (fewer no-shows and late cancellations)",
    "skills": [
        {"key": "recall", "version": "1.0.0", "actions": ["find_overdue", "invite"], "standing": "find_overdue"},
        {"key": "scheduling", "version": "1.0.0", "actions": ["find_gaps", "offer_slot", "book"], "standing": "find_gaps"},
        {"key": "follow_up", "version": "1.0.0", "actions": ["missed_call_text"], "standing": None},
        {"key": "reporting", "version": "1.0.0", "actions": ["daily_summary"], "standing": "daily_summary"},
    ],
}


def test_health_needs_no_token():
    assert client.get("/health").json()["status"] == "ok"


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong"}, {"Authorization": "t" * 40}])
def test_plan_refuses_without_the_token(headers):
    assert client.post("/plan", json=BODY, headers=headers).status_code == 401


def test_plan_refuses_everything_when_no_token_is_configured(monkeypatch):
    monkeypatch.setenv("ORCHESTRATOR_TOKEN", "")
    assert client.post("/plan", json=BODY, headers={"Authorization": "Bearer "}).status_code == 401


def test_plans_each_standing_routine():
    r = client.post("/plan", json=BODY, headers=AUTH)
    assert r.status_code == 200
    assert [(t["skill"], t["action"]) for t in r.json()["tasks"]] == [
        ("recall", "find_overdue"), ("scheduling", "find_gaps"), ("reporting", "daily_summary"),
    ]
    assert all(t["confidence"] == 1.0 for t in r.json()["tasks"])


def test_weekly_trigger_asks_for_the_weeks_scorecard():
    r = client.post("/plan", json={**BODY, "trigger": "weekly"}, headers=AUTH)
    rep = [t for t in r.json()["tasks"] if t["skill"] == "reporting"][0]
    assert rep["input"] == {"period": "week"}


def test_refuses_unknown_fields_so_personal_data_cant_slip_in():
    r = client.post("/plan", json={**BODY, "patient": {"phone": "+12145550101"}}, headers=AUTH)
    assert r.status_code == 422


def test_ignores_a_standing_routine_that_isnt_one_of_the_skills_actions():
    body = {**BODY, "skills": [{"key": "recall", "version": "1.0.0", "actions": ["invite"], "standing": "find_overdue"}]}
    assert client.post("/plan", json=body, headers=AUTH).json()["tasks"] == []
