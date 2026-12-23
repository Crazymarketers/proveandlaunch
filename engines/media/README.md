# Media service: research that sees and listens

Turns one uploaded image, video or sound file into a **creative evidence record**: what the file really is, its frames
where they matter (with timestamps), a storyboard, scene cuts, a timestamped transcript, measured sound facts, what the
vision model saw (observed kept apart from interpreted), everything on one timeline, and flags with time ranges
("the voice says 20% at 0:04 but the screen shows 15%"). Design: `docs/superpowers/specs/2026-12-05-multimodal-research-design.md`.

ProveAndLaunch's own code (Apache-2.0), on the shared engine kit. Port 8106.

## Flow

The app (`products/prove/research/media/analysis.ts`, scheduled job) does:

1. `POST /runs` with `{"scenario": "analyse", "start": false, "inputs": {kind, mime, bytes, quality}, "llm": ...}`
2. `PUT /runs/{id}/media/parts/{n}` for every part, in order (raw bytes, 8 MB at most each, never more than `bytes`)
3. `POST /runs/{id}/start`, then `GET /runs/{id}` until it finishes

Inside the run (`service/media_core/analyse.py`): checking → scanning → reading → frames → listening → looking → timeline.
A file that fails a check comes back as `{"status": "refused", "reason": ...}`; the app shows its own message per reason.

## Safety

- Real type from bytes (`sniff.py`, mirrors `products/prove/research/media/formats.ts`), size and length limits checked again here.
- **Virus scan first** (ClamAV `clamd`, its own container on the internal `scan` network). Fails closed: if the
  scanner can't be reached the run fails and the file is never decoded. `MEDIA_SCAN=off` is for local tests only and
  `/health` reports it.
- Decoders (`sandbox.py`): no shell, `-protocol_whitelist file,pipe` (no web addresses from crafted playlists or
  subtitles), memory / CPU / file-size / open-file limits, a wall-clock timeout, a clean environment. Codec allow-list
  in `probe.py`. Images: 40 MP size-bomb guard, EXIF orientation applied, all metadata (location, camera) dropped.
- Container: read-only root, non-root user, all capabilities dropped, run folders in `/tmp` (tmpfs) gone with the run.
- Text found in frames or speech is the business's ad: kept as data, never followed; the vision prompt says so, and the
  app fences it before any persona sees it. The vision model is told not to infer sensitive traits or identify people.

## Smart brief scenarios

- `transcribe`: one spoken answer (audio, at most 10 MB and 2 minutes), sent with the same parts route. Same gate as
  `analyse` (size, real type, virus scan first), then local speech-to-text only. No model key, no vision.
- `brief`: the business's words, answers, audience and short notes on its files in; suggestions out (`brief.py`), each
  with its sources (S1, S2...) or "estimate", plus up to 3 questions to ask next. One call to the research AI model
  through the metering gateway. Sources are fenced as data; links, emails and phone numbers are stripped.
- Website reading (`webpage.py`): https and port 443 only, no IP literals or credentials, every resolved address must be
  public, the connection is pinned to the checked address with TLS verified for the name, up to 3 redirects each
  re-checked, HTML or text only, 1.5 MB and 8 s caps, visible words only (no scripts or styles).

## Speech to text

Faster-Whisper on the CPU, inside this service: no recording leaves it and there is no per-minute cost. The model is
baked into the image at build time (`WHISPER_MODEL=base` by default in `docker-compose.yml`; `tiny` or `small` also
work) and never downloaded at run time. Without it, records say "no transcript" and coverage is `partial`.

## Tests

```bash
cd engines/media/service && python -m pytest -q    # needs ffmpeg on PATH; fixtures are generated with ffmpeg/Pillow
```

Covers the sandbox (web addresses refused, timeouts, memory cap), probing, scene cuts on a video with known cuts at
3 s and 6 s, frame choice, storyboard, image orientation and metadata, animated GIF, size bombs, loudness, silence and
clipping, every timeline flag, the clamd protocol, the whole scenario (video, sound, image, refusals, virus, scanner
down) and the HTTP routes. Real speech and a real vision model run in the Mac acceptance runs (step 7).

## Known limits

- Tone, mood and music aren't judged: only measured sound facts and the transcript (deep mode with a model that takes
  audio directly is a later console switch).
- Attached subtitle tracks are counted but not read yet; burned-in text is read from the frames.
- The Debian `ffmpeg` package is installed at build time; this cloud environment can't reach Debian mirrors, so the
  image is built and tested in CI and on the Mac.
