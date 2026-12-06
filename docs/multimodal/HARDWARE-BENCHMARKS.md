# Hardware benchmarks

**Status: not started.** The numbers come from the Mac acceptance run (`engines/scripts/acceptance.sh media`), which
waits until the Mac is free after the engines thread's TinyTroupe rerun.

| Step | Machine | Model | Time | Notes |
|---|---|---|---|---|
| Image analysis (1 ad) | Mac | qwen2.5vl:7b (Ollama) | — | |
| Video analysis (~6 s fixture) | Mac | qwen2.5vl:7b + Whisper base | — | |
| Voice answer transcription | Mac | Whisper base | — | |
| Smart brief suggestions | Mac | qwen2.5vl:7b | — | |
| Ad test with a video ad | Mac | qwen2.5vl:7b (TinyTroupe) | — | |

For reference, the engines thread's text-only runs on the same Mac (qwen2.5:7b): Concordia 781 s, MiroFish 484 s,
AgentSociety 623 s, Mesa 384 s (`docs/simulation/TEST-RESULTS.md`).
