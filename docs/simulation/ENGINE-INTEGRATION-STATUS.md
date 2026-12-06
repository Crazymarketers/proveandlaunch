# Engine integration status

Short view for the owner. Detail: `IMPLEMENTATION-TRACKER.md`; facts: `ENGINE-REGISTRY.json`.

**Default engine per product (real-model runs on qwen2.5:7b passed for Idea, Reaction and Market; Ad needs a vision model):**
Ad → TinyTroupe · Idea → Concordia · Reaction → MiroFish engine · Market → AgentSociety 2 (Mesa as switchable second).

| Status | Engines |
|---|---|
| End-to-end tested (real model) | Concordia, MiroFish engine, AgentSociety 2, Mesa |
| Adapter built | TinyTroupe (real run crashed in an upstream memory step; guard added, rerun with a vision model owed) |
| Licence verified, plan ready | SOTOPIA, AgentTorch, OASIS, Generative Agents, YuLan-OneSim, Y Social, GAMA, SocioVerse (method only), AgentScope |
| Blocked | GenSim (academic use only) |
| Not identified | SimCore (link asked) |

Businesses and salespeople see product names only (Ad test, Idea test, Reaction, Market), never engine names.
