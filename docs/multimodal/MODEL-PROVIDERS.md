# Model providers

Decision (person, 2026-12-05): **one image-capable model plus local speech**.

| Job | Model | Where it runs | Changed by |
|---|---|---|---|
| Looking at images and storyboards | The model on the console's "Research AI model" card (must accept images) | Through the LLM gateway, per run | Super admin, Console → Integrations |
| Speech to text | Faster-Whisper (`tiny`, `base` or `small`), baked into the media service image | On the machine running the media service; no audio leaves it | `WHISPER_MODEL` build arg |
| Smart brief suggestions | Same Research AI model | Gateway | Same card |
| Native video/audio model ("deep" mode) | Not used yet | — | Later, as a console switch |

- Local acceptance runs use Ollama `qwen2.5vl:7b` (`ACCEPT_VISION_MODEL`), 16k context.
- File analysis and smart brief suggestions are **not charged** to businesses for now ("Absorb for now", 2026-12-05);
  tokens are recorded on `creative_evidence.tokens` and `briefs.tokens` and shown on the console card.
- Provider and model names appear only in the super admin console.
