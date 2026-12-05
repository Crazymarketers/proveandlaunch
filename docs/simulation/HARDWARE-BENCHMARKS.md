# Hardware benchmarks

**Status: waiting on the first real-model runs on the owner's Mac (Ollama).** No numbers are filled in until a run
writes `reviews/engine-acceptance/<engine>-<model>.json`; nothing here is estimated.

| Engine | Product | Model | Machine | Personas × rounds | Wall time | Peak RAM | Tokens | Result |
|---|---|---|---|---|---|---|---|---|
| TinyTroupe | Ad | qwen2.5:7b | owner's Mac | — | — | — | — | pending |
| Concordia | Idea | qwen2.5:7b | owner's Mac | — | — | — | — | pending |
| MiroFish engine | Reaction | qwen2.5:7b | owner's Mac | — | — | — | — | pending |
| AgentSociety 2 | Market | qwen2.5:7b | owner's Mac | — | — | — | — | pending |
| Mesa | Market | qwen2.5:7b | owner's Mac | — | — | — | — | pending |

Mock-mode reference (cloud build container, no model): Mesa `adoption` 1,000 people × 5 years runs in under a second;
the image builds and passes its 7 tests in CI.
