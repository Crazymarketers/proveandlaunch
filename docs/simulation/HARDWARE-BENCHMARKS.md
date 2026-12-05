# Hardware benchmarks

First real-model runs, 2026-12-05, on the owner's Mac (Apple Silicon), model in Ollama on the host GPU, engines in
Docker one at a time. Model: qwen2.5:7b unless noted. Numbers come from `reviews/engine-acceptance/` on that Mac; nothing
here is estimated. These are functional runs on a small local model, not quality benchmarks.

| Engine | Product | Model | People × rounds | Wall time | Peak container RAM | Tokens (prompt / completion / total) | Result |
|---|---|---|---|---|---|---|---|
| Mesa | Market | qwen2.5:7b | 12 × 1 | 384 s | 318 MiB | 13,318 / 3,322 / 16,640 | passed |
| AgentSociety 2 | Market | qwen2.5:7b | 12 × 1 | 623 s | 416 MiB | 38,115 / 4,086 / 42,201 | passed |
| MiroFish engine | Reaction | qwen2.5:7b | 6 × 3 | 484 s | 151 MiB | 23,535 / 4,827 / 28,362 | passed |
| Concordia | Idea | qwen2.5:7b | 12 × 1 | 781 s | 182 MiB | 127,831 / 5,346 / 133,177 | passed |
| TinyTroupe | Ad | pal-qwen2.5vl:3b-16k (vision, 16k context) | 12 × 1 | 2,640 s (crashed) | 502 MiB | 59,237 / 45,324 / 104,561 | failed: upstream memory step on an unparseable answer (guard added since) |

Notes
- Market on Mesa used about 40 % of AgentSociety's tokens and 60 % of its time for the same plan.
- Concordia's Idea test is the most prompt-heavy (about 10× more prompt than completion tokens).
- The Ad test needs a vision model: qwen2.5:7b is text-only, and qwen2.5vl:3b's default 4,096-token context is
  smaller than TinyTroupe's 7,541-token prompts.
- MiroFish's ontology prompt took over 120 s on the 7B model, hence the longer local timeout (`LLM_UPSTREAM_TIMEOUT`,
  600 s by default in local mode).
- Disk: the five engine images take about 8.9 GB plus build cache.
