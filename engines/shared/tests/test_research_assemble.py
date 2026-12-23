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


def test_a_concern_is_not_filed_by_letters_inside_another_word():
    """"feel" holds "fee", "know" holds "now", "sometimes" holds "time": these put concerns under the wrong heading."""
    phrased = {
        "I feel rushed into this": "Other concerns",
        "I would like to hear feedback first": "Other concerns",
        "Nobody I know uses it": "Other concerns",
        "It has a serious flaw": "Other concerns",
        "The fees are unclear": "Price and value",
        "The payment terms worry me": "Price and value",
        "It is costly": "Price and value",
        "Unaffordable for a small shop": "Price and value",
        "It is unavailable where I live": "Availability and access",
        "An unreliable seller": "Trust and proof",
        "Not right now": "Timing",
    }
    assert {t: concern_label(t) for t in phrased} == phrased
