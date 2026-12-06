# SPDX-License-Identifier: Apache-2.0
"""Assembly rules found on the first real-model runs (qwen2.5:7b on Ollama)."""
from engine_service.research.assemble import Mention, concern_label, themes


def test_themes_only_keep_evidence_ids_the_app_sent():
    """A model put barrier text in `cites`; that must never reach evidenceIds (the app's schema rejects it)."""
    rows = themes([Mention("P01", "Too expensive for us", ["E1", "High cost of the plan", "E7", "e1"])], 1, known={"E1", "E2"})
    assert rows[0]["evidenceIds"] == ["E1"]


def test_themes_without_known_refs_keep_only_well_formed_ids():
    rows = themes([Mention("P01", "Too expensive", ["E1", "not an id"])], 1)
    assert rows[0]["evidenceIds"] == ["E1"]


def test_how_a_small_model_phrases_barriers_still_gets_a_real_label():
    phrased = {
        "Limited internet connectivity in rural areas": "Availability and access",
        "Unreliable electricity supply": "Availability and access",
        "Low disposable income among small businesses": "Price and value",
        "Currency fluctuations make it pricier": "Price and value",
        "Strong competition from local providers": "Competition and alternatives",
        "Free alternatives like spreadsheets": "Competition and alternatives",
        "Lack of awareness about digital bookkeeping": "Awareness and skills",
        "Low digital literacy among owners": "Awareness and skills",
        "Concerns about data privacy and security": "Trust and proof",
    }
    assert {t: concern_label(t) for t in phrased} == phrased
