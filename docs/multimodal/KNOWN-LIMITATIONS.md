# Known limitations

1. **The media service is local only.** In production `RESEARCH_MEDIA_URL` is unset, so uploaded files stay "being
   checked" and runs that need them can't start. Hosting it (a container host that can run FFmpeg and ClamAV; Workers
   can't) is a separate decision.
2. **No real-model media run yet.** All tests use fixtures and fakes; the Mac acceptance run is pending.
3. **No native video or audio model.** Video is judged from a storyboard of key frames plus the transcript; motion
   between frames, music mood and tone of voice are only partly captured.
4. **Speech is transcribed in the language Whisper detects**; on-screen text in non-Latin scripts depends on the vision
   model.
5. **No fine-tuning.** Blocked until labelled outcome data exists (see TRAINING-DATA-SCHEMA.md).
6. **Real view-through data** (3-second views, watch time) isn't ingested from ad platforms, so timestamp feedback can't
   be calibrated yet; click rate is the only real measure.
7. **Persona chat about frames** isn't built (only the mock engine supports chat).
8. **Not charged.** File analysis and smart brief tokens are absorbed for now.
9. **Up to 10 ads per Ad test** (the spec's 20-creative experiment is not supported by the current limit).
