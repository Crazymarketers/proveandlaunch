# Test results

## Automated (2026-12-06, branch `claude/project-thread-h7nde6` after merging main ece2a9c)

| Suite | Command | Result |
|---|---|---|
| App (vitest: RLS, permissions, media, brief, screens, learning) | `npm test` | 2,099 passed, 15 skipped (real-model files skip unless enabled) |
| Media service (pytest, fixtures with known pictures, speech and timing) | `cd engines/media/service && PYTHONPATH=.:../../shared pytest tests` | 78 passed |
| Type check / lint | `npx tsc --noEmit`, `npx eslint .` | clean |

Media-specific app tests: `products/prove/tests/research/media-*.test.ts`, `ad-test-media*.test.ts`, `wizard-media.test.tsx`,
`ad-results-screen.test.tsx`, `brief-*.test.ts`, `owner-files-screen.test.tsx`, `products/prove/tests/research/creative-outcomes.test.ts`,
`tests/loop/learning-area.test.ts` (ad by ad), `tests/loop/ad-by-ad-screen.test.tsx`, `tests/security/body.test.ts`.

These use fixtures and fake models. They prove the plumbing, checks and screens, not the quality of a real model's
judgement.

## Real-model acceptance

**Not run yet.** `engines/scripts/acceptance.sh media` (needs macOS `say`, Docker and Ollama with
`ACCEPT_VISION_MODEL`, default `qwen2.5vl:7b`) runs `tests/acceptance/media.real.test.ts` in two stages:

1. `MEDIA_ACCEPTANCE=media`: the image ad (vision must read "missed", "booking", "start free" or "$99"), a generated
   video (frames, seen frame, transcript matching the spoken line, loudness, storyboard), a voice answer, and the smart
   brief (at least 6 suggested fields).
2. `MEDIA_ACCEPTANCE=adtest`: a TinyTroupe Ad test with that video ad and an image ad; the video ad must come back with
   an expert critique and timestamp feedback.

Results will be written to `reviews/engine-acceptance/SUMMARY.md` on the Mac and copied here.
