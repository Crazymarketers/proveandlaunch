# Implementation tracker

Status per capability: **verified** (automated tests and a real-model run), **partial** (built and tested with
fixtures, no real-model run yet), **blocked**, or **not started**. PR 57, steps 1–7.

| Capability | Status | Where |
|---|---|---|
| Upload in parts, sniffing, encryption, quota, 90-day expiry | partial | `products/prove/research/media/store.ts`, route `api/research/media/.../parts/[n]` |
| Virus scan (fails closed), sandboxed ffprobe | partial | `engines/media/service/media_core/scan.py`, `sandbox.py`, `probe.py` |
| Static and animated images | partial | `images.py`, `analyse.py` |
| Video frames, first 3 seconds, scene changes, storyboard | partial | `frames.py` |
| Sound extraction, loudness, silence | partial | `audio.py` |
| Speech to text (Faster-Whisper, local) | partial | `speech.py`, `transcribe.py` |
| On-screen text and observations (one vision model) | partial | `observe.py` |
| Said/shown timeline and offer matching | partial | `timeline.py` |
| Evidence record, validated and stored encrypted | partial | `products/prove/research/media/analysis.ts`, `research.creative_evidence` |
| Expert critique rubric (8 criteria, weighted) | partial | `products/prove/research/ad-test.ts` |
| Timestamped feedback for video and sound ads | partial | Ad test adapter, `AdMediaFeedbackSchema` |
| Video and sound ads in the Ad test | partial | `AdSchema` formats video/audio |
| Media as evidence for Idea and Reaction | partial | `media/evidence-source.ts` |
| Smart brief (typed, spoken, URL) with sources | partial | `products/prove/research/brief/`, `brief.py`, `webpage.py` |
| Wizard upload, "What we saw and heard", brief assistant | partial | `app/marketing/research/new/` |
| Results "Ad by ad" | partial | `results/Sections.tsx` |
| Console "Seeing and listening" | partial | `products/prove/research/console.ts` |
| Owner files panel | partial | `app/app/research/MediaStorage.tsx` |
| Learning "Ad by ad: predicted vs real" | partial | `products/prove/learning/creatives.ts`, `LearningView.tsx` |
| Adversarial embedded instructions | partial | prompt guard + schema checks, tests in `engines/media/service/tests` |
| Tenant isolation of media | verified (DB tests) | `products/prove/tests/research/media-*.test.ts` |
| Real-model acceptance (image, video, voice, brief, Ad test with video) | not started | `tests/acceptance/media.real.test.ts`, `acceptance.sh media` |
| Hardware benchmarks | not started | HARDWARE-BENCHMARKS.md |
| Hosted media service for production | not started | Hosting decision owed |
| Native video/audio model (deep mode) | not started | Later, console switch |
| 20-creative experiment | blocked | Ad test allows up to 10 ads |
| Fine-tuning and predictive calibration on outcomes | blocked | No labelled outcome dataset yet |
| Charging credits for analysis | not started | "Absorb for now" (2026-12-05) |
