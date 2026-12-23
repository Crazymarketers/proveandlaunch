# `ad_test` scenario (TinyTroupe)

Runs an Ad test for ProveAndLaunch inside the TinyTroupe engine service. The app side is
`products/prove/research/adapters/tinytroupe.ts`; the design is `docs/superpowers/specs/2026-12-04-ad-test-design.md`.

- `inputs.py`: what the app sends (validated at `POST /runs`).
- `core.py`: the protocol (individual evaluation → group discussion → adversarial review → interviews → synthesis),
  aggregation and the output document. No TinyTroupe import, so it is tested with a fake.
- `driver.py`: the same steps on TinyTroupe v0.7.0 (`TinyPerson`, `TinyWorld`, image stimuli via `see`). The only file
  that imports TinyTroupe. Its OpenAI client points at the service's metering gateway (`ctx.llm_base_url`).
- `prompts.py`: every piece of business text is fenced as data, with a random tag, as an ad the persona looks at.

Video and audio ads (the app's media service, `engines/media`, does the seeing and listening first):
- A `video` ad carries its storyboard (one JPEG of timed key frames) as its asset and a `media` block: what the
  vision model saw in each key frame, the speech-to-text transcript with times, measured sound facts and measured
  problems (hook empty, CTA brief, too quiet...). An `audio` ad has the `media` block and no picture.
- Personas see the storyboard plus what is said and what is on screen, all fenced like ad copy, and answer extra
  questions: would the first 3 seconds stop them, does it work with the sound off, when they knew the brand, and
  where they would stop. They never see the measured problems, so their reactions stay an audience's reactions.
- A creative strategist (the "critic" in the transcript) scores every ad 0-5 on the rubric: hook, relevance,
  clarity, offer (15% each), trust, differentiation, CTA, execution (10% each), citing times (`0:03`), speech
  (`said 0:05`), measured problems (`measured:cta_brief`) or text parts. Citations that don't exist are dropped,
  and a critique missing any criterion is left out. The critique is reported apart from the audience's scores.
- Each video/audio ad row gets `media`: share held by the first 3 seconds, sound-off and voice-match scores (video
  with sound), median time the brand was recognised, share who watched to the end, and up to 5 moments where
  people stopped, with their reasons and what was on screen and said at that time.

Notes:
- Ads are shown one at a time in a different order per persona; memory is kept so memorability can be asked
  unprompted at the end. Order is shuffled to balance any carry-over between ads.
- `GOAL_WEIGHTS` must match `products/prove/research/ad-test.ts` (a test compares them).

Tests (no real LLM):

```bash
python3 -m pytest engines/tinytroupe/service/scenarios/ad_test/tests -q     # core, with fake agents
# with TinyTroupe installed (the engine image), the driver test also runs against a fake OpenAI-format server
```

TinyTroupe downloads tiktoken's `cl100k_base` file on first use; the engine image should bake it in
(`TIKTOKEN_CACHE_DIR`) because the service has no general internet access.
