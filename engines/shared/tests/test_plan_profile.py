"""A persona's profile (finding IND-014) reaches the prompt, with guesses marked, and older personas read unchanged."""
from engine_service.research.plan import Persona

BASE = {"key": "P01", "segment": "CEO", "label": "CEO, Lagos", "role": "CEO", "needs": ["Pay on time"], "objections": ["Price"]}


def test_without_a_profile_the_description_is_unchanged():
    assert "(assumed)" not in Persona.model_validate(BASE).describe()
    assert Persona.model_validate(BASE).describe() == Persona.model_validate({**BASE, "profile": None}).describe()


def test_profile_fields_reach_the_description_and_guesses_are_marked():
    p = Persona.model_validate({**BASE, "profile": {"buyingRole": "decides", "trigger": "A missed payday", "criteria": ["Value for money"],
                                                    "currentSolution": "spreadsheets", "channels": ["Search"], "assumed": ["channels"]}})
    d = p.describe()
    assert "decides on the purchase" in d
    assert "starts looking when: A missed payday" in d
    assert "uses today: spreadsheets" in d
    assert "finds out through: Search (assumed)" in d
    assert "spreadsheets (assumed)" not in d
