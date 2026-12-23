# Concordia engine service: scenarios

`scenarios/idea_test.py` is the Idea test scenario (design: `docs/superpowers/specs/2026-12-04-idea-test-design.md`).
It plugs into the engines service scaffold (FastAPI app, metering gateway, Docker; see
`docs/superpowers/specs/2026-12-04-research-engines-design.md`, "Contract additions for the research adapters") through
`SCENARIOS` in `scenarios/__init__.py`. Concordia is pinned at v2.4.0 (`702998f`, Apache 2.0) and used unchanged.

- `idea_test_math.py`: the arithmetic (price range, revenue index, recommended price, retention, viability). No LLM.
- `idea_test.py`: personas as Concordia minimal entities, fixed-scale questions, B2B buying-group meetings or B2C group
  talk, a sceptic's challenge, retention month by month, then one LLM call for the written parts (template fallback).

## Tests (no network, no LLM, no cost)

```bash
python -m venv .venv && .venv/bin/pip install -r requirements-test.txt
cd engines/concordia/service && ../../../.venv/bin/python -m pytest -q tests
```

`UPDATE_FIXTURE=1` rewrites `products/prove/tests/research/fixtures/concordia-idea-test-answer.json` (and its copy in `tests/fixtures/` here); the TypeScript adapter test maps
it, so the scenario's JSON and `products/prove/research/models/idea-test/map.ts` can't drift apart.
