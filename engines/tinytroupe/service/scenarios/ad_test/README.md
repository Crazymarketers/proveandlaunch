# `ad_test` scenario (TinyTroupe)

Runs an Ad test for ProveAndLaunch inside the TinyTroupe engine service. The app side is
`modules/research/adapters/tinytroupe.ts`; the design is `docs/superpowers/specs/2026-12-04-ad-test-design.md`.

- `inputs.py`: what the app sends (validated at `POST /runs`).
- `core.py`: the protocol (individual evaluation → group discussion → adversarial review → interviews → synthesis),
  aggregation and the output document. No TinyTroupe import, so it is tested with a fake.
- `driver.py`: the same steps on TinyTroupe v0.7.0 (`TinyPerson`, `TinyWorld`, image stimuli via `see`). The only file
  that imports TinyTroupe. Its OpenAI client points at the service's metering gateway (`ctx.llm_base_url`).
- `prompts.py`: every piece of business text is fenced as data, with a random tag, as an ad the persona looks at.

Notes:
- Ads are shown one at a time in a different order per persona; memory is kept so memorability can be asked
  unprompted at the end. Order is shuffled to balance any carry-over between ads.
- `GOAL_WEIGHTS` must match `modules/research/ad-test.ts` (a test compares them).

Tests (no real LLM):

```bash
python3 -m pytest engines/tinytroupe/service/scenarios/ad_test/tests -q     # core, with fake agents
# with TinyTroupe installed (the engine image), the driver test also runs against a fake OpenAI-format server
```

TinyTroupe downloads tiktoken's `cl100k_base` file on first use; the engine image should bake it in
(`TIKTOKEN_CACHE_DIR`) because the service has no general internet access.
