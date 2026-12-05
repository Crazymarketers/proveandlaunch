# Research that sees and listens: images, video and audio

Design for your OK · 2026-12-05 · thread "Extend research to images, video and audio"

Built from your ChatGPT spec ("Prove and Launch Winning Ads AI Training") and the code on main today. Nothing here is built yet.

## 1. Where we are today

- **Ad test** already takes three ad formats: text, image (PNG, JPEG or WebP, up to 1.5 MB, stored encrypted in the private R2 bucket, deleted 90 days after use) and *video script* (text only). Personas look at an image ad as a real image. There is no real video or audio anywhere.
- **Idea, Reaction and Market tests** take text only.
- **Research AI model card** (console) holds one address, one chat model and one embedding model. Nothing says whether the model can see images or hear audio.
- The ChatGPT spec's older MiroFish setup (Qwen2.5-VL 3B, FFmpeg, Faster-Whisper, 6 frames at 512 px) is **not in this repo**. The spec itself says end-to-end video was never shown working, so I treat it as a reference, not code to reuse.

## 2. The big pieces

### 2.1 A new media service (the "eyes and ears")
Cloudflare Workers can't run FFmpeg or speech-to-text, so media analysis runs as one more engine service beside the other engines (Docker, `engines/media`, port 8106, same hardening, same `npm run engines:up`).

What it does with each upload:
1. **Checks the file**: real type from its bytes (never the name), size and length limits, virus scan (ClamAV), then decodes it in a locked-down process (no network, read-only disk, memory and time limits, FFmpeg allowed to read local files only, so a crafted video can't make it fetch a web address).
2. **Images**: fixes rotation, strips location and camera data, keeps the original, makes a smaller copy for the AI.
3. **Video**: length, size, aspect ratio, frame rate, audio track, burned-in and attached subtitles, scene changes. Picks frames where they matter: the first 3 seconds (the hook), every scene cut, text changes, the product reveal and the final call to action. More frames for short, fast-cut ads. Every frame keeps its timestamp.
4. **Audio** (and the sound in a video): timestamped transcript with confidence (Faster-Whisper, runs locally, free), plus measured facts: loudness, clipping, silence, speaking speed, pauses, music vs speech share. It never claims a "tone" or "mood" it didn't measure.
5. **One timeline**: transcript, on-screen text, frames and sound events lined up, so we can flag things like "voiceover says 20% off at 0:04 but the screen shows 15%", "brand first appears at 0:11", "CTA on screen for 0.8 s".
6. Returns a **creative evidence record** (below). The service keeps nothing after the run.

### 2.2 The creative evidence record
Stored per business, row-level secured like every tenant table: creative id, file hash, real type, size, length, frames (timestamps, stored encrypted in R2), extracted text, transcript, sound measurements, what was **observed** kept apart from what was **interpreted**, what couldn't be analysed, and which model and settings were used. The original file is always the evidence: personas see the real image or frames, never just a text description.

### 2.3 Ad test upgrade (the main ask)
- New formats: **video** and **audio** alongside image and text. The old "video script" stays for ads that only exist on paper.
- Personas **see** the real frames (as a storyboard of key frames with timestamps) and **hear** through the transcript and the measured sound facts. When the chosen AI model can take video or audio directly ("deep mode"), it gets the real clip instead.
- New questions for video and audio: would you stop scrolling in the first 3 seconds, does it make sense with the sound off, when did you realise who it's from, did the voice match what you saw, where would you stop watching.
- An **expert critique** next to the audience reaction (kept separate, as the spec asks): hook, clarity, relevance, offer, trust, differentiation, CTA, execution, scored 0 to 5 with the frame, timestamp or line it's based on, why it could fail and what to change. Weights default to the spec's direct-response weights and are editable per goal. A score is never shown as a conversion chance.
- Results get **timestamp feedback** ("0:00–0:03: no product, no person, likely scroll-past") with the frame shown beside it.

### 2.4 The other models: where seeing and listening helps
| Model | What it gains | Verdict |
|---|---|---|
| **Idea test** | Product photos, packaging, a landing page screenshot or a demo video as part of the offer. Buyers in the scenario react to what the product looks like, not just its description. | **Build** |
| **Reaction test** | The social post itself (image or video with caption) as the thing people react to and share. | **Build** |
| **Market test** | Works on numbers (price, size of market, competitors). Media adds little. It gets the price and offer facts pulled from the evidence record, never the media. | **Facts only** |
| **Persona chat** | Ask a persona about a specific frame ("what did you think at 0:05?"). | **Build** (small) |
| **Evidence gathering** | Reading competitors' ad images. | **Later** (needs a source we're allowed to use) |
| Engines from the brief (SOTOPIA etc.) | Can take the same evidence record once they're added. | **Later**, with the engines thread |

### 2.5 "Training": what's honest
Following your spec: we set up the instructions, the rubric, the evidence and the protocol now. We do **not** claim the model is trained. The Learning area already records real campaign results; I'll add the link from each real result back to the creative's evidence record and the predicted rank, so later we can measure "did the test pick the real winner". Fine-tuning stays marked **blocked** until there is enough real, consented, labelled data from one business (never mixed across businesses without permission).

### 2.6 Smart brief: tell it once, by voice or text, and it fills in the rest (added 2026-12-05)
The brief becomes the start of every test. The business describes what they do, gives their website and who they think they sell to, by typing **or by talking**, and uploads any images, video or audio they have. The system then suggests everything else a test needs, and a person adjusts it before anything runs.

- **Talk instead of type.** A "Talk it through" button records the person in the browser. Each turn is transcribed by our own speech-to-text (free, nothing sent to an outside voice service), and the assistant answers with the next useful question ("Who signs off on buying this?", "What does it cost?"), shown as text and optionally read aloud by the browser. It's turn by turn (speak, then it replies), not a live phone-style call. The transcript is kept with the brief so they can read and correct it.
- **Reads their website.** We fetch the public pages they give us (home, pricing, about) through a locked-down fetcher: public web addresses only, no internal or private addresses, size and time limits, text only, every page treated as data and never as instructions.
- **Looks at and listens to their media.** Uploaded ads, product photos, demo videos or recorded pitches go through the media service, and what's seen and heard (product, price on screen, who appears, what's promised) feeds the suggestions and the personas.
- **What it suggests**, each with a **Suggested** label and where it came from ("from your brief", "from your website", "from your video at 0:12", or "assumption"):
  - the goal and success measure, product, offer and price, geography, funnel stage;
  - the **ideal customer profile**: segments, buyer roles and who decides, company size and team size for B2B, budget, needs, objections, how they buy;
  - competitors to compare against;
  - which test fits best (Ad, Idea, Reaction, Market), focus group size and mix, rounds and the questions to ask;
  - for the desired-outcome mode, a realistic target.
- **People stay in charge.** Owners, marketing leads and marketing members (the researchers) can edit, remove or add anything; every change is kept as the business's own answer, never overwritten by a later suggestion. Approving the focus group and the spend stays with owners and marketing leads, as today. Nothing runs on suggestions alone.
- **One brief, used everywhere.** Edits to the brief flow into the test form, the personas, the estimate and the results page, so they don't type the same thing twice. Follow-up tests start from the same brief.
- **Honest limits.** Suggestions are a starting point, not research findings; anything that's a guess is labelled as one, and the persona and audience rules from the research layer (evidence-backed vs assumption, no stereotypes) still apply.
- **Cost.** Reading the website and drafting suggestions are a few calls to the research AI model, shown before they run. Speech-to-text is free (runs in our media service).

## 3. What each person sees
- **Super admin (console)**: the Research AI model card gains a "Seeing and listening" part: vision model (defaults to the chat model, with a live check that it really accepts images), speech-to-text (built-in local, or a provider's), optional deep-mode model for direct video/audio, quality mode (standard or deep), and the upload limits. The research console shows the media service's health, each capability as verified / partial / blocked, and media processing use and cost by business. Provider and engine names appear only here.
- **Marketing team** (`/marketing/research/new` and results): the wizard starts with the smart brief (type or "Talk it through", website, uploads), then shows every suggested field ready to edit. Upload image, video or audio per ad with a progress bar, then a "What we saw and heard" check before running (key frames with timestamps, transcript, on-screen text, anything we couldn't read) so they can fix a bad upload before paying. The estimate shows the extra credits for video and audio. Results add the expert critique, the timestamp feedback with frames, and a sound-off verdict. Same components and styles as today, all five states, phone width.
- **Owner/admin** (`/app/research`): can give and edit the brief the same way, and the overview shows media tests alongside the rest, storage used against the limit, and the 90-day delete date. Owners and marketing leads can upload; salespeople can't.

## 4. Security (built in, tested first)
- Type from bytes, never names; one list of allowed types; size and length limits checked in the app **and** again in the service.
- Virus scan before any decoder touches the file. Decoders run with no network, no shell, read-only disk, memory/CPU/time caps, as a non-root user.
- Location and camera data removed from images; frames and files encrypted with the business's own key, stored in the private bucket, deleted after 90 days.
- Big files upload in pieces through our server straight into the private bucket (no public upload links), each piece checked.
- Text found inside an image, a subtitle or a transcript is treated as part of the ad, never as instructions to the AI (same guard as ad copy today), with tests that plant instructions in images and audio.
- Every query in the business's own context, every upload and delete in the audit log, tests that one business can't reach another's media.

## 5. Formats (first version)
- **Images**: PNG, JPEG, WebP, GIF (also animated), HEIC/HEIF, AVIF. Up to 10 MB.
- **Video**: MP4, MOV, M4V, WebM. Up to 200 MB and 3 minutes.
- **Audio**: MP3, WAV, M4A/AAC, OGG/OPUS, FLAC. Up to 50 MB and 5 minutes.
- **Left out for now**, and refused with a clear message: SVG (can carry scripts), TIFF, BMP, AVI, MKV, WMV, FLV, 3GP, MPEG, PDF/DOCX/PPTX. These are older or riskier to decode; we can add them once the core is proven. 20 creatives per test (as today). Storage per business goes from 200 MB to 5 GB because of video.

## 6. Cost and model decisions (yours)
- **Seeing costs more than reading.** Each frame is an image to the AI. To keep cost down, standard mode sends a video's key frames as **one storyboard image** per persona look (frames tiled, timestamps printed on them). Deep mode sends frames separately or the clip itself. The estimate before every run already shows "up to N credits"; it will count frames and audio minutes.
- **Watch the "mini" trap**: some cheap models charge many more tokens per image, so a picture can cost as much as on the bigger model. The console check will show the per-image cost of the chosen model.
- **Speech-to-text** runs locally in the media service by default: no per-minute cost.
- **Tests on your Mac with Ollama** (as you chose): a vision model such as Qwen2.5-VL 7B (or Qwen3-VL if your Mac has the memory) plus Faster-Whisper. Ollama models don't take audio directly, so on the Mac "listening" is transcript plus sound measurements. That's honest and fully testable.
- **Production model**: needs to accept images. Direct video and audio input needs a model that supports it (for example Google's Gemini family), which would be a second provider and key. I recommend starting without it: storyboard plus transcript covers most of what matters, and deep mode can be switched on later from the console.
- Hosting: the media service runs where the engines run. Engines are local-only today, so production hosting for the engines (and this service) is still open.

## 7. Build order (test-first, one PR per step)
1. Media contract, allowed types, upload in pieces, evidence record table, isolation and permission tests.
2. Media service: checks, scan, images, video frames and scenes, audio transcript and measurements, timeline. Real-file fixtures with known details (what's on screen, what's said, when).
3. Ad test: video and audio formats, storyboard, new questions, expert critique, timestamp feedback.
4. Idea and Reaction tests take media; Market gets the facts; persona chat about frames.
5. Smart brief: voice turns, website reader, suggestions with sources, edit and lock-in, feeding every test.
6. Console, marketing and owner screens.
7. Real-result link for the Learning area, docs (the spec's 11 files, where they don't already exist), acceptance runs on your Mac.

## 8. What I need from you
1. OK on this design (or changes).
2. ~~The production model choice~~ Decided 2026-12-05: one image-capable model on the console card, key-frame storyboard, free local speech-to-text; direct video/audio model later as a console switch.
